import { randomUUID } from 'crypto';
import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Moves the starter's naive wallets onto the event store (ADR 0003, spec
 * §3.3.1). For every (owner, currency) of the legacy `wallets` table:
 * - one user account stream, opened with `AccountOpened`; its id is the
 *   legacy wallet id (the smallest one if there are duplicates, see below),
 *   so ids clients already hold stay valid;
 * - for every legacy wallet with balance > 0, an opening-balance journal
 *   entry: account credited, `external:<CUR>:<shard>` debited (that money
 *   entered before the ledger existed), with postings, so the books balance.
 *   The event metadata names the legacy wallet (`legacyWalletId`).
 * Then `wallets` is renamed to `wallets_legacy` (kept read-only for audit).
 *
 * Duplicates: the starter had no unique (owner, currency), and its
 * `getOrCreateForUser` race could create two USD wallets for one user. The
 * ledger allows one account per owner and currency, so duplicates are merged
 * into the account with the smallest id: no money is lost (each duplicate
 * keeps its own opening entry), the other ids answer 404 afterwards and stay
 * listed in `wallets_legacy`. The merge is logged.
 *
 * Nothing is skipped silently: an unknown currency, a negative/malformed
 * balance or a balance above the ledger's account limit aborts the migration
 * (its transaction rolls back, `wallets` stays untouched).
 *
 * Frozen history: payload shapes, limits and the shard function are copied
 * here on purpose (event schema v1) instead of importing application code.
 */
const CURRENCIES = new Set(['USD', 'EUR', 'UAH']);
const SYSTEM_SHARDS = 8;
// Same value as MAX_BALANCE_MINOR in src/ledger/domain/money.ts at the time.
const MAX_BALANCE_MINOR = 10n ** 15n;

/** FNV-1a of the account id, same as src/ledger/application/system-accounts.ts. */
function shardFor(accountId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < accountId.length; i++) {
    hash ^= accountId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % SYSTEM_SHARDS;
}

/** numeric(18,2) text such as "100.00" -> minor units, exact. */
function toMinor(walletId: string, balance: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(balance);
  if (!match) {
    throw new Error(
      `Wallet ${walletId}: balance ${balance} cannot be migrated (negative or malformed)`,
    );
  }
  return BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
}

interface LegacyWallet {
  id: string;
  owner_id: string;
  currency: string;
  balance: string;
}

export class BackfillLegacyWallets1765929600001 implements MigrationInterface {
  name = 'BackfillLegacyWallets1765929600001';

  public async up(q: QueryRunner): Promise<void> {
    // Blocks writers of an older app version for the whole migration (it
    // runs in one transaction), so no deposit can land in `wallets` after it
    // was read and be lost from the ledger. Readers are not blocked.
    await q.query(`LOCK TABLE "wallets" IN EXCLUSIVE MODE`);

    const wallets: LegacyWallet[] = await q.query(
      `SELECT "id", "ownerId" AS "owner_id", "currency", "balance"::text AS "balance"
       FROM "wallets" ORDER BY "ownerId", "currency", "id"`,
    );

    // Group by (owner, currency); the first (smallest id) is the account id.
    const groups = new Map<string, LegacyWallet[]>();
    for (const w of wallets) {
      if (!CURRENCIES.has(w.currency)) {
        throw new Error(`Wallet ${w.id}: unsupported currency ${w.currency}`);
      }
      const key = `${w.owner_id}:${w.currency}`;
      groups.set(key, [...(groups.get(key) ?? []), w]);
    }

    for (const group of groups.values()) {
      const account = group[0];
      const amounts = group.map((w) => ({
        w,
        amount: toMinor(w.id, w.balance),
      }));
      const total = amounts.reduce((sum, a) => sum + a.amount, 0n);
      if (total > MAX_BALANCE_MINOR) {
        throw new Error(
          `Wallet ${account.id}: balance ${total} minor units exceeds the account limit ${MAX_BALANCE_MINOR}`,
        );
      }
      if (group.length > 1) {
        // eslint-disable-next-line no-console
        console.warn(
          `Merging duplicate legacy wallets ${group.map((w) => w.id).join(', ')} into ${account.id}`,
        );
      }

      await this.openAccount(q, account);
      let version = 1;
      for (const { w, amount } of amounts) {
        if (amount === 0n) continue;
        version += 1;
        await this.openingEntry(q, account, w.id, amount, version);
      }
    }

    // Keep the old data for audit; the application no longer writes it.
    await q.query(`ALTER TABLE "wallets" RENAME TO "wallets_legacy"`);
  }

  private async openAccount(q: QueryRunner, account: LegacyWallet) {
    await q.query(
      `INSERT INTO "account_balances"
         ("account_id", "kind", "owner_id", "currency", "stream_version")
       VALUES ($1, 'user', $2, $3, 1)`,
      [account.id, account.owner_id, account.currency],
    );
    const [{ global_position: position }] = await q.query(
      `INSERT INTO "events" ("event_id", "stream_id", "stream_version", "type",
                             "schema_version", "payload", "metadata")
       VALUES ($1, $2, 1, 'AccountOpened', 1, $3, $4)
       RETURNING "global_position"`,
      [
        randomUUID(),
        account.id,
        JSON.stringify({
          accountId: account.id,
          kind: 'user',
          currency: account.currency,
          ownerId: account.owner_id,
        }),
        JSON.stringify({ actor: { type: 'system', id: 'migration' } }),
      ],
    );
    await q.query(
      `UPDATE "account_balances" SET "last_position" = $2 WHERE "account_id" = $1`,
      [account.id, position],
    );
  }

  /** Opening-balance entry: account +amount, external shard -amount. */
  private async openingEntry(
    q: QueryRunner,
    account: LegacyWallet,
    legacyWalletId: string,
    amount: bigint,
    accountVersion: number,
  ) {
    const [external] = await q.query(
      `SELECT "account_id", "stream_version"::text AS "stream_version"
       FROM "account_balances" WHERE "code" = $1 FOR UPDATE`,
      [`external:${account.currency}:${shardFor(account.id)}`],
    );
    const entryId = randomUUID();
    const metadata = JSON.stringify({
      actor: { type: 'system', id: 'migration' },
      legacyWalletId,
    });
    const legs = [
      {
        accountId: account.id,
        version: String(accountVersion),
        type: 'AccountCredited',
        signed: amount,
        counterparty: external.account_id,
      },
      {
        accountId: external.account_id,
        version: (BigInt(external.stream_version) + 1n).toString(),
        type: 'AccountDebited',
        signed: -amount,
        counterparty: account.id,
      },
    ];
    for (const leg of legs) {
      const [{ global_position: position }] = await q.query(
        `INSERT INTO "events" ("event_id", "stream_id", "stream_version", "type",
                               "schema_version", "payload", "metadata")
         VALUES ($1, $2, $3, $4, 1, $5, $6)
         RETURNING "global_position"`,
        [
          randomUUID(),
          leg.accountId,
          leg.version,
          leg.type,
          JSON.stringify({
            entryId,
            amountMinor: amount.toString(),
            currency: account.currency,
            reason: 'opening_balance',
            counterpartyAccountId: leg.counterparty,
          }),
          metadata,
        ],
      );
      await q.query(
        `INSERT INTO "postings"
           ("global_position", "entry_id", "account_id", "currency", "amount_minor")
         VALUES ($1, $2, $3, $4, $5)`,
        [
          position,
          entryId,
          leg.accountId,
          account.currency,
          leg.signed.toString(),
        ],
      );
      await q.query(
        `UPDATE "account_balances"
         SET "posted_minor" = "posted_minor" + $2::bigint,
             "stream_version" = $3, "last_position" = $4, "updated_at" = now()
         WHERE "account_id" = $1`,
        [leg.accountId, leg.signed.toString(), leg.version, position],
      );
    }
  }

  public async down(): Promise<void> {
    // Events written after the backfill cannot be folded back into a column.
    throw new Error('BackfillLegacyWallets migration cannot be reverted');
  }
}

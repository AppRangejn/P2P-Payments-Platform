import { randomUUID } from 'crypto';
import { migrations } from '../../src/migrations';
import { reconcile } from './reconcile';
import { resetDatabase, testDataSource } from './helpers';

/**
 * Migration of the starter's naive wallets onto the event store: balances
 * are preserved exactly, ids stay valid, the books balance, and bad legacy
 * data stops the migration instead of being dropped silently.
 */
describe('Backfill of legacy wallets (integration)', () => {
  const BASELINE_ONLY = 1;

  /** Two legacy owners; `owner` picks which one a wallet belongs to. */
  async function seedLegacy(
    wallets: Array<{
      id: string;
      owner: 0 | 1;
      currency: string;
      balance: string;
    }>,
  ) {
    await resetDatabase(BASELINE_ONLY);
    const ds = testDataSource();
    await ds.initialize();
    try {
      const owners = [randomUUID(), randomUUID()];
      for (const id of owners) {
        await ds.query(
          `INSERT INTO users (id, email, "passwordHash") VALUES ($1, $2, 'x')`,
          [id, `legacy-${id}@example.com`],
        );
      }
      for (const w of wallets) {
        await ds.query(
          `INSERT INTO wallets (id, "ownerId", currency, balance) VALUES ($1, $2, $3, $4)`,
          [w.id, owners[w.owner], w.currency, w.balance],
        );
      }
    } finally {
      await ds.destroy();
    }
  }

  it('moves every wallet onto an event stream with its exact balance and id', async () => {
    const legacy = [
      {
        id: randomUUID(),
        owner: 0 as const,
        currency: 'USD',
        balance: '100.00',
      },
      {
        id: randomUUID(),
        owner: 0 as const,
        currency: 'EUR',
        balance: '12.34',
      },
      { id: randomUUID(), owner: 0 as const, currency: 'UAH', balance: '0.00' },
      // Just below the ledger's account limit (1e15 minor units), exact.
      {
        id: randomUUID(),
        owner: 1 as const,
        currency: 'USD',
        balance: '9999999999999.99',
      },
    ];
    await seedLegacy(legacy);

    const ds = testDataSource();
    await ds.initialize();
    try {
      await ds.runMigrations({ transaction: 'each' });

      const rows: Array<{
        account_id: string;
        posted: string;
        currency: string;
      }> = await ds.query(
        `SELECT account_id, posted_minor::text AS posted, currency
           FROM account_balances WHERE kind = 'user' ORDER BY account_id`,
      );
      const expected = legacy
        .map((w) => ({
          account_id: w.id,
          posted: BigInt(w.balance.replace('.', '')).toString(),
          currency: w.currency,
        }))
        .sort((a, b) => a.account_id.localeCompare(b.account_id));
      expect(rows).toEqual(expected);

      const [{ legacy_rows }] = await ds.query(
        `SELECT count(*)::int AS legacy_rows FROM wallets_legacy`,
      );
      expect(legacy_rows).toBe(legacy.length);
      const [{ old_table }] = await ds.query(
        `SELECT to_regclass('public.wallets') IS NULL AS old_table`,
      );
      expect(old_table).toBe(true);

      expect(await reconcile(ds)).toEqual([]);
    } finally {
      await ds.destroy();
    }
  });

  it('merges duplicate wallets of one owner and currency without losing money', async () => {
    // The starter's getOrCreateForUser race could create these.
    const ids = [randomUUID(), randomUUID()].sort();
    await seedLegacy([
      { id: ids[1], owner: 0, currency: 'USD', balance: '5.50' },
      { id: ids[0], owner: 0, currency: 'USD', balance: '10.00' },
    ]);
    const ds = testDataSource();
    await ds.initialize();
    try {
      await ds.runMigrations({ transaction: 'each' });
      const accounts: Array<{ account_id: string; posted: string }> =
        await ds.query(
          `SELECT account_id, posted_minor::text AS posted
         FROM account_balances WHERE kind = 'user'`,
        );
      // One account (the smallest id) holding the sum of both.
      expect(accounts).toEqual([{ account_id: ids[0], posted: '1550' }]);
      // Each legacy wallet keeps its own opening entry, named in metadata.
      const origins: Array<{ legacy: string; amount: string }> = await ds.query(
        `SELECT metadata->>'legacyWalletId' AS legacy, payload->>'amountMinor' AS amount
         FROM events WHERE stream_id = $1 AND type = 'AccountCredited'
         ORDER BY legacy`,
        [ids[0]],
      );
      expect(origins).toEqual(
        [
          { legacy: ids[0], amount: '1000' },
          { legacy: ids[1], amount: '550' },
        ].sort((a, b) => a.legacy.localeCompare(b.legacy)),
      );
      const [{ n }] = await ds.query(
        `SELECT count(*)::int AS n FROM wallets_legacy`,
      );
      expect(n).toBe(2);
      expect(await reconcile(ds)).toEqual([]);
    } finally {
      await ds.destroy();
    }
  });

  it.each([
    [
      'an unsupported currency',
      { currency: 'GBP', balance: '1.00' },
      /unsupported currency/,
    ],
    [
      'a negative balance',
      { currency: 'USD', balance: '-5.00' },
      /cannot be migrated/,
    ],
    [
      'a balance above the account limit',
      { currency: 'USD', balance: '10000000000000.01' },
      /exceeds the account limit/,
    ],
  ])(
    'stops on %s and leaves the legacy data untouched',
    async (_n, bad, message) => {
      await seedLegacy([{ id: randomUUID(), owner: 0, ...bad }]);
      const ds = testDataSource();
      await ds.initialize();
      try {
        await expect(ds.runMigrations({ transaction: 'each' })).rejects.toThrow(
          message,
        );
        const [{ wallets }] = await ds.query(
          `SELECT count(*)::int AS wallets FROM wallets`,
        );
        expect(wallets).toBe(1);
        const [{ users }] = await ds.query(
          `SELECT count(*)::int AS users FROM account_balances WHERE kind = 'user'`,
        );
        expect(users).toBe(0);
        // The backfill (last migration) is not recorded as applied.
        const applied: Array<{ name: string }> = await ds.query(
          `SELECT name FROM migrations`,
        );
        expect(applied.map((m) => m.name)).not.toContain(
          migrations[migrations.length - 1].name,
        );
      } finally {
        await ds.destroy();
      }
    },
  );
});

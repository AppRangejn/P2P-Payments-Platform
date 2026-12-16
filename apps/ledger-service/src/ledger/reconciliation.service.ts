import { ConflictException, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import {
  AccountState,
  DomainError,
  LedgerEvent,
  parseMinor,
  replay,
  upcast,
} from './domain';

export interface ReconciliationPeriod {
  from?: Date;
  to?: Date;
}

export interface CurrencyTotal {
  currency: string;
  /** Sum of positive postings (credits to accounts), minor units. */
  creditsMinor: string;
  /** Sum of negative postings as a positive number (debits), minor units. */
  debitsMinor: string;
  /** credits - debits; must be "0". */
  netMinor: string;
  postings: number;
}

export interface ReconciliationReport {
  /** True only if every check below passed. */
  consistent: boolean;
  checkedAt: string;
  period: { from: string | null; to: string | null };
  /** Highest event position visible in the snapshot the report was built on. */
  snapshotPosition: string;
  /** Global double-entry invariant for the period (spec §4.2 Admin). */
  zeroSum: {
    ok: boolean;
    currencies: CurrencyTotal[];
    /** Journal entries (per currency) whose postings do not sum to zero. */
    unbalancedEntries: Array<{
      entryId: string;
      currency: string;
      netMinor: string;
    }>;
  };
  /** Full rebuild from the event log vs the projections (spec §4.2 Ledger). */
  rebuild: {
    ok: boolean;
    accountsChecked: number;
    eventsReplayed: number;
    /** Human-readable differences; capped, see `truncated`. */
    mismatches: string[];
    truncated: boolean;
  };
}

const ACCOUNTS_PER_CHUNK = 200;
const MAX_REPORTED = 100;

/**
 * Reconciliation (spec §4.2): proves, from the append-only event log alone,
 * that the books are consistent.
 *
 * 1. Zero-sum: all postings of the period sum to 0 per currency and per
 *    journal entry. The DB trigger already enforces this at commit; this is
 *    the independent check that it still holds (restores, manual edits, bugs).
 * 2. Rebuild: every account stream is replayed with the production reducer
 *    and compared with `account_balances` (posted, held, status, version,
 *    last position), the open `holds` rows and the sum of its postings.
 *
 * Everything runs in ONE read-only REPEATABLE READ transaction, so the report
 * is one consistent snapshot even while the ledger keeps taking writes (no
 * false alarms from a half-applied command, and no locks on the hot path).
 * Memory is bounded: accounts are replayed in chunks, not all at once. The
 * full rebuild is O(events); run it on admin demand or from a scheduler, not
 * per user request. One run per instance at a time.
 */
@Injectable()
export class ReconciliationService {
  private running = false;

  constructor(private readonly dataSource: DataSource) {}

  async run(period: ReconciliationPeriod = {}): Promise<ReconciliationReport> {
    if (this.running) {
      throw new ConflictException('A reconciliation is already running');
    }
    this.running = true;
    try {
      return await this.dataSource.transaction('REPEATABLE READ', async (m) => {
        await m.query('SET TRANSACTION READ ONLY');
        // A full rebuild of a large ledger legitimately takes longer than a
        // request; the cap only protects against a runaway query.
        await m.query(`SELECT set_config('statement_timeout', '300000', true)`);
        return this.build(m, period);
      });
    } finally {
      this.running = false;
    }
  }

  private async build(
    m: EntityManager,
    period: ReconciliationPeriod,
  ): Promise<ReconciliationReport> {
    const from = period.from ?? null;
    const to = period.to ?? null;
    const [{ position }]: Array<{ position: string }> = await m.query(
      `SELECT COALESCE(MAX("global_position"), 0)::text AS "position"
       FROM "events"`,
    );

    // [from, to): half-open, so adjacent periods never double count.
    const inPeriod = `($1::timestamptz IS NULL OR "created_at" >= $1)
                      AND ($2::timestamptz IS NULL OR "created_at" < $2)`;
    const totals: Array<{
      currency: string;
      credits: string;
      debits: string;
      net: string;
      postings: string;
    }> = await m.query(
      `SELECT "currency",
              COALESCE(SUM("amount_minor") FILTER (WHERE "amount_minor" > 0), 0)::text AS "credits",
              COALESCE(-SUM("amount_minor") FILTER (WHERE "amount_minor" < 0), 0)::text AS "debits",
              SUM("amount_minor")::text AS "net",
              COUNT(*)::text AS "postings"
       FROM "postings" WHERE ${inPeriod}
       GROUP BY "currency" ORDER BY "currency"`,
      [from, to],
    );
    const unbalanced: Array<{
      entry_id: string;
      currency: string;
      net: string;
    }> = await m.query(
      `SELECT "entry_id", "currency", SUM("amount_minor")::text AS "net"
       FROM "postings" WHERE ${inPeriod}
       GROUP BY "entry_id", "currency"
       HAVING SUM("amount_minor") <> 0
       ORDER BY "entry_id" LIMIT ${MAX_REPORTED}`,
      [from, to],
    );
    const currencies: CurrencyTotal[] = totals.map((t) => ({
      currency: t.currency,
      creditsMinor: t.credits,
      debitsMinor: t.debits,
      netMinor: t.net,
      postings: Number(t.postings),
    }));
    const zeroOk =
      currencies.every((c) => c.netMinor === '0') && unbalanced.length === 0;

    const rebuild = await this.rebuild(m);

    return {
      consistent: zeroOk && rebuild.ok,
      checkedAt: new Date().toISOString(),
      period: {
        from: from?.toISOString() ?? null,
        to: to?.toISOString() ?? null,
      },
      snapshotPosition: position,
      zeroSum: {
        ok: zeroOk,
        currencies,
        unbalancedEntries: unbalanced.map((u) => ({
          entryId: u.entry_id,
          currency: u.currency,
          netMinor: u.net,
        })),
      },
      rebuild,
    };
  }

  private async rebuild(
    m: EntityManager,
  ): Promise<ReconciliationReport['rebuild']> {
    const mismatches: string[] = [];
    let truncated = false;
    let accountsChecked = 0;
    let eventsReplayed = 0;
    const report = (message: string) => {
      if (mismatches.length < MAX_REPORTED) mismatches.push(message);
      else truncated = true;
    };

    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      // Keyset pagination over account ids: constant memory, no OFFSET scans.
      const balances: Array<{
        account_id: string;
        posted_minor: string;
        held_minor: string;
        status: string;
        stream_version: string;
        last_position: string;
      }> = await m.query(
        `SELECT "account_id", "posted_minor"::text AS "posted_minor",
                "held_minor"::text AS "held_minor", "status",
                "stream_version"::text AS "stream_version",
                "last_position"::text AS "last_position"
         FROM "account_balances" WHERE "account_id" > $1
         ORDER BY "account_id" LIMIT $2`,
        [after, ACCOUNTS_PER_CHUNK],
      );
      if (balances.length === 0) break;
      after = balances[balances.length - 1].account_id;
      const ids = balances.map((b) => b.account_id);

      const rows: Array<{
        stream_id: string;
        type: string;
        schema_version: number;
        payload: unknown;
        global_position: string;
      }> = await m.query(
        `SELECT "stream_id", "type", "schema_version", "payload",
                "global_position"::text AS "global_position"
         FROM "events" WHERE "stream_id" = ANY($1::uuid[])
         ORDER BY "stream_id", "stream_version"`,
        [ids],
      );
      const holdRows: Array<{
        account_id: string;
        hold_id: string;
        amount_minor: string;
      }> = await m.query(
        `SELECT "account_id", "hold_id", "amount_minor"::text AS "amount_minor"
         FROM "holds" WHERE "status" = 'active' AND "account_id" = ANY($1::uuid[])`,
        [ids],
      );
      const sums: Array<{ account_id: string; total: string }> = await m.query(
        `SELECT "account_id", SUM("amount_minor")::text AS "total"
         FROM "postings" WHERE "account_id" = ANY($1::uuid[])
         GROUP BY "account_id"`,
        [ids],
      );
      const postingSum = new Map(sums.map((s) => [s.account_id, s.total]));

      const streams = new Map<
        string,
        { events: LedgerEvent[]; last: string; error?: string }
      >();
      for (const row of rows) {
        const stream = streams.get(row.stream_id) ?? { events: [], last: '0' };
        try {
          stream.events.push(
            upcast({
              type: row.type,
              schemaVersion: row.schema_version,
              payload: row.payload,
            }),
          );
        } catch (err) {
          stream.error = describe(err);
        }
        stream.last = row.global_position;
        streams.set(row.stream_id, stream);
        eventsReplayed++;
      }

      for (const b of balances) {
        accountsChecked++;
        const stream = streams.get(b.account_id);
        if (!stream) {
          report(
            `${b.account_id}: projection exists but the event stream is empty`,
          );
          continue;
        }
        let state: AccountState | undefined;
        try {
          if (stream.error) throw new Error(stream.error);
          state = replay(stream.events);
        } catch (err) {
          // A stream the reducer rejects is itself a finding, not a 500.
          report(
            `${b.account_id}: stream cannot be replayed (${describe(err)})`,
          );
          continue;
        }
        if (!state) continue;
        const differs = (
          what: string,
          projected: unknown,
          rebuilt: unknown,
        ) => {
          if (String(projected) !== String(rebuilt)) {
            report(
              `${b.account_id}: ${what} projection=${projected} rebuilt=${rebuilt}`,
            );
          }
        };
        differs('posted', b.posted_minor, state.postedMinor);
        differs('held', b.held_minor, state.heldMinor);
        differs('status', b.status, state.status);
        differs('version', b.stream_version, state.version);
        differs('last_position', b.last_position, stream.last);
        differs(
          'postings sum',
          postingSum.get(b.account_id) ?? '0',
          state.postedMinor,
        );

        const open = holdRows.filter((h) => h.account_id === b.account_id);
        differs('active holds', open.length, state.activeHolds.size);
        for (const h of open) {
          const inStream = state.activeHolds.get(h.hold_id);
          if (
            !inStream ||
            inStream.amountMinor !== parseMinor(h.amount_minor)
          ) {
            report(
              `${b.account_id}: hold ${h.hold_id} differs from the stream`,
            );
          }
        }
      }
    }
    return {
      ok: mismatches.length === 0 && !truncated,
      accountsChecked,
      eventsReplayed,
      mismatches,
      truncated,
    };
  }
}

function describe(err: unknown): string {
  return err instanceof DomainError || err instanceof Error
    ? err.message
    : 'unknown error';
}

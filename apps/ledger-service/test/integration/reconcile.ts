import { DataSource } from 'typeorm';
import {
  AccountState,
  LedgerEvent,
  parseMinor,
  replay,
  upcast,
} from '../../src/ledger/domain';

/**
 * Test-side reconciliation (spec §4.2 "rebuild from the event log and compare
 * with the materialised projection"). Rebuilds every stream from `events`
 * with the production reducer and returns a list of human-readable
 * mismatches; an empty list means the books are consistent:
 * - replayed state == `account_balances` (posted, held, status, version);
 * - `last_position` == last event of the stream;
 * - open holds in the stream == `holds` rows with status active;
 * - SUM(postings) == posted balance, per account;
 * - SUM(postings) == 0 per currency globally and per journal entry.
 */
export async function reconcile(ds: DataSource): Promise<string[]> {
  const problems: string[] = [];

  const events: Array<{
    stream_id: string;
    type: string;
    schema_version: number;
    payload: unknown;
    global_position: string;
  }> = await ds.query(
    `SELECT "stream_id", "type", "schema_version", "payload",
            "global_position"::text AS "global_position"
     FROM "events" ORDER BY "stream_id", "stream_version"`,
  );
  const streams = new Map<string, { events: LedgerEvent[]; last: string }>();
  for (const row of events) {
    const stream = streams.get(row.stream_id) ?? { events: [], last: '0' };
    stream.events.push(
      upcast({
        type: row.type,
        schemaVersion: row.schema_version,
        payload: row.payload,
      }),
    );
    stream.last = row.global_position;
    streams.set(row.stream_id, stream);
  }

  const balances: Array<{
    account_id: string;
    posted_minor: string;
    held_minor: string;
    status: string;
    stream_version: number;
    last_position: string;
  }> = await ds.query(
    `SELECT "account_id", "posted_minor"::text AS "posted_minor",
            "held_minor"::text AS "held_minor", "status", "stream_version",
            "last_position"::text AS "last_position"
     FROM "account_balances"`,
  );
  const activeHolds: Array<{
    account_id: string;
    hold_id: string;
    amount_minor: string;
  }> = await ds.query(
    `SELECT "account_id", "hold_id", "amount_minor"::text AS "amount_minor"
       FROM "holds" WHERE "status" = 'active'`,
  );
  const postingSums: Array<{ account_id: string; total: string }> =
    await ds.query(
      `SELECT "account_id", SUM("amount_minor")::text AS "total"
       FROM "postings" GROUP BY "account_id"`,
    );
  const postingSum = new Map(postingSums.map((r) => [r.account_id, r.total]));

  if (balances.length !== streams.size) {
    problems.push(`${balances.length} accounts but ${streams.size} streams`);
  }
  for (const row of balances) {
    const stream = streams.get(row.account_id);
    const state: AccountState | undefined = stream && replay(stream.events);
    if (!state) {
      problems.push(`${row.account_id}: no event stream`);
      continue;
    }
    const expect = (what: string, projected: unknown, rebuilt: unknown) => {
      if (String(projected) !== String(rebuilt)) {
        problems.push(
          `${row.account_id}: ${what} projection=${projected} rebuilt=${rebuilt}`,
        );
      }
    };
    expect('posted', row.posted_minor, state.postedMinor);
    expect('held', row.held_minor, state.heldMinor);
    expect('status', row.status, state.status);
    expect('version', row.stream_version, state.version);
    expect('last_position', row.last_position, stream?.last);
    expect(
      'postings sum',
      postingSum.get(row.account_id) ?? '0',
      state.postedMinor,
    );

    const holdRows = activeHolds.filter((h) => h.account_id === row.account_id);
    expect('active holds', holdRows.length, state.activeHolds.size);
    for (const h of holdRows) {
      const open = state.activeHolds.get(h.hold_id);
      if (!open || open.amountMinor !== parseMinor(h.amount_minor)) {
        problems.push(
          `${row.account_id}: hold ${h.hold_id} differs from stream`,
        );
      }
    }
  }

  const byCurrency: Array<{ currency: string; total: string }> = await ds.query(
    `SELECT "currency", SUM("amount_minor")::text AS "total"
     FROM "postings" GROUP BY "currency"`,
  );
  for (const r of byCurrency) {
    if (r.total !== '0') problems.push(`global ${r.currency} sum = ${r.total}`);
  }
  const unbalanced: Array<{ entry_id: string }> = await ds.query(
    `SELECT "entry_id" FROM "postings" GROUP BY "entry_id", "currency"
     HAVING SUM("amount_minor") <> 0`,
  );
  for (const r of unbalanced) problems.push(`entry ${r.entry_id} unbalanced`);

  return problems;
}

import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { reconcile } from './reconcile';
import {
  api,
  createTestApp,
  createWallet,
  registerUser,
  TestApp,
} from './helpers';

/**
 * Event sourcing + double entry on a real Postgres (spec §4.2 Ledger, §6
 * "reconciliation test: after a series of random operations the sum of all
 * postings is zero").
 */
describe('Ledger invariants (integration)', () => {
  let t: TestApp;
  let ds: DataSource;

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.app.get(DataSource);
  });
  afterAll(async () => {
    await t?.app.close();
  });

  it('after random concurrent operations the projection equals a replay of the events and all entries sum to zero', async () => {
    const users = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const token = await registerUser(t.baseUrl);
        return { token, walletId: await createWallet(t.baseUrl, token, 50) };
      }),
    );

    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    // 120 operations in bursts of 20 parallel requests; some withdrawals are
    // bound to fail with 400 (insufficient funds) — they must leave no trace.
    const statuses: number[] = [];
    for (let burst = 0; burst < 6; burst++) {
      const results = await Promise.all(
        Array.from({ length: 20 }, () => {
          const u = users[random(users.length)];
          const op = random(2) === 0 ? 'deposit' : 'withdraw';
          const amount = `${random(40) + 1}.${String(random(100)).padStart(2, '0')}`;
          return api(
            t.baseUrl,
            'POST',
            `/wallets/${u.walletId}/${op}`,
            u.token,
            {
              amount,
            },
          );
        }),
      );
      statuses.push(...results.map((r) => r.status));
    }
    expect(statuses.every((s) => s === 201 || s === 400)).toBe(true);
    expect(statuses.filter((s) => s === 201).length).toBeGreaterThan(60);

    expect(await reconcile(ds)).toEqual([]);

    // Money is conserved: what users hold is exactly what entered from outside.
    const [{ users_total, external_total }] = await ds.query(
      `SELECT SUM(posted_minor) FILTER (WHERE kind = 'user')::text AS users_total,
              SUM(posted_minor) FILTER (WHERE kind = 'external')::text AS external_total
       FROM account_balances WHERE currency = 'USD'`,
    );
    expect(BigInt(users_total) + BigInt(external_total)).toBe(0n);
    for (const u of users) {
      const w = await api(t.baseUrl, 'GET', `/wallets/${u.walletId}`, u.token);
      expect(w.body.balance).toMatch(/^\d+\.\d{2}$/);
    }

    // One integration message per successful operation (+ initial deposits).
    const [{ n }] = await ds.query(
      `SELECT count(*)::int AS n FROM outbox WHERE type = 'BalanceChanged'`,
    );
    expect(n).toBe(statuses.filter((s) => s === 201).length + users.length);
  });

  it('spreads system-account load over shards and never deadlocks across many wallets', async () => {
    const wallets = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const token = await registerUser(t.baseUrl);
        return { token, walletId: await createWallet(t.baseUrl, token, 100) };
      }),
    );
    const results = await Promise.all(
      Array.from({ length: 96 }, (_, i) => {
        const w = wallets[i % wallets.length];
        const op = i % 3 === 0 ? 'withdraw' : 'deposit';
        return api(t.baseUrl, 'POST', `/wallets/${w.walletId}/${op}`, w.token, {
          amount: '1.00',
        });
      }),
    );
    expect(results.map((r) => r.status).filter((s) => s !== 201)).toEqual([]);

    const [{ shards }] = await ds.query(
      `SELECT count(DISTINCT p.account_id)::int AS shards
       FROM postings p JOIN account_balances a USING (account_id)
       WHERE a.kind = 'external'`,
    );
    expect(shards).toBeGreaterThan(1);
    expect(await reconcile(ds)).toEqual([]);
  });

  describe('database-level guards (independent of application code)', () => {
    it.each([
      ['UPDATE', `UPDATE events SET payload = '{}'::jsonb`],
      ['DELETE', `DELETE FROM events`],
      ['TRUNCATE', `TRUNCATE postings CASCADE`],
      [
        'UPDATE postings',
        `UPDATE postings SET amount_minor = amount_minor * 2`,
      ],
    ])('the event log is append-only: %s is rejected', async (_name, sql) => {
      await expect(ds.query(sql)).rejects.toThrow(/append-only/);
    });

    it('refuses to COMMIT a journal entry that does not sum to zero', async () => {
      const [{ account_id: accountId }] = await ds.query(
        `SELECT account_id FROM account_balances WHERE code = 'external:USD:0'`,
      );
      const runner = ds.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      try {
        // A single posting: money created from nothing. Each statement is
        // accepted; the deferred trigger rejects the entry at COMMIT.
        const [{ version }] = await runner.query(
          `SELECT stream_version + 1 AS version FROM account_balances WHERE account_id = $1`,
          [accountId],
        );
        const [{ global_position: position }] = await runner.query(
          `INSERT INTO events (event_id, stream_id, stream_version, type, schema_version, payload)
           VALUES ($1, $2, $3, 'AccountCredited', 1, '{}'::jsonb) RETURNING global_position`,
          [randomUUID(), accountId, version],
        );
        await runner.query(
          `INSERT INTO postings (global_position, entry_id, account_id, currency, amount_minor)
           VALUES ($1, $2, $3, 'USD', 500)`,
          [position, randomUUID(), accountId],
        );
        await expect(runner.commitTransaction()).rejects.toThrow(
          /not balanced/,
        );
      } finally {
        if (runner.isTransactionActive) await runner.rollbackTransaction();
        await runner.release();
      }
      // Nothing of it was persisted.
      expect(await reconcile(ds)).toEqual([]);
    });

    it('refuses a posting in a currency other than its account', async () => {
      const [{ account_id: usd }] = await ds.query(
        `SELECT account_id FROM account_balances WHERE code = 'external:USD:1'`,
      );
      const runner = ds.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      try {
        const [{ global_position: position }] = await runner.query(
          `INSERT INTO events (event_id, stream_id, stream_version, type, schema_version, payload)
           SELECT $1, $2, stream_version + 1, 'AccountCredited', 1, '{}'::jsonb
           FROM account_balances WHERE account_id = $2
           RETURNING global_position`,
          [randomUUID(), usd],
        );
        await expect(
          runner.query(
            `INSERT INTO postings (global_position, entry_id, account_id, currency, amount_minor)
             VALUES ($1, $2, $3, 'EUR', 1)`,
            [position, randomUUID(), usd],
          ),
        ).rejects.toThrow(/fk_posting_account_currency/);
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    });

    it('refuses negative available money on a user account', async () => {
      const token = await registerUser(t.baseUrl);
      const walletId = await createWallet(t.baseUrl, token, 10);
      await expect(
        ds.query(
          `UPDATE account_balances SET posted_minor = -1 WHERE account_id = $1`,
          [walletId],
        ),
      ).rejects.toThrow(/ck_user_available_non_negative/);
    });

    it('refuses two events with the same stream version', async () => {
      const token = await registerUser(t.baseUrl);
      const walletId = await createWallet(t.baseUrl, token);
      await expect(
        ds.query(
          `INSERT INTO events (event_id, stream_id, stream_version, type, schema_version, payload)
           VALUES ($1, $2, 1, 'AccountOpened', 1, '{}'::jsonb)`,
          [randomUUID(), walletId],
        ),
      ).rejects.toThrow(/uq_events_stream_version/);
    });
  });
});

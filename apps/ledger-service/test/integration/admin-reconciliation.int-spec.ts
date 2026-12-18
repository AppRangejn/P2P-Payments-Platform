import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { SERVICE_TOKEN } from '../../src/auth/token-keys';
import { ReconciliationService } from '../../src/ledger/reconciliation.service';
import {
  api,
  createTestApp,
  createWallet,
  registerUser,
  TestApp,
} from './helpers';
import { reconcile } from './reconcile';

/**
 * Admin reconciliation endpoint (spec §4.2): admin-only, global zero-sum for
 * a period and a full rebuild of every projection from the event log, on a
 * real Postgres. Tamper tests corrupt the data on purpose and always restore
 * it, so the independent test-side oracle (`reconcile.ts`) stays usable.
 */
describe('Admin reconciliation (integration)', () => {
  let t: TestApp;
  let ds: DataSource;
  let admin: string;
  const jwt = new JwtService();

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.app.get(DataSource);
    admin = await adminToken();
  });
  afterAll(async () => {
    await t?.app.close();
  });

  /** Registers a user, promotes it in the DB and logs in again (role is in the token). */
  async function adminToken(): Promise<string> {
    const email = `admin-${randomUUID()}@example.com`;
    const password = 'password123';
    const reg = await api(t.baseUrl, 'POST', '/auth/register', undefined, {
      email,
      password,
    });
    expect(reg.status).toBe(201);
    await ds.query(`UPDATE "users" SET "role" = 'admin' WHERE "email" = $1`, [
      email,
    ]);
    const login = await api(t.baseUrl, 'POST', '/auth/login', undefined, {
      email,
      password,
    });
    return login.body.accessToken;
  }

  const report = (query = '', token = admin) =>
    api(t.baseUrl, 'GET', `/admin/v1/reconciliation${query}`, token);

  function serviceToken(userId: string): string {
    const iat = Math.floor(Date.now() / 1000);
    return jwt.sign(
      { act: { sub: userId }, iat, exp: iat + 60, jti: randomUUID() },
      {
        privateKey: t.keys.service.privateKey,
        algorithm: 'ES256',
        keyid: t.keys.service.kid,
        issuer: SERVICE_TOKEN.issuer,
        audience: SERVICE_TOKEN.audience,
        subject: SERVICE_TOKEN.subject,
      },
    );
  }

  const subOf = (token: string) => jwt.decode<{ sub: string }>(token).sub;

  /** Some real money movement: deposits, a withdrawal, a transfer via hold + capture. */
  async function activity() {
    const aliceToken = await registerUser(t.baseUrl);
    const bobToken = await registerUser(t.baseUrl);
    const aliceWallet = await createWallet(t.baseUrl, aliceToken, 100);
    const bobWallet = await createWallet(t.baseUrl, bobToken, 5);
    await api(
      t.baseUrl,
      'POST',
      `/wallets/${aliceWallet}/withdraw`,
      aliceToken,
      {
        amount: '7.25',
      },
    );
    const holdId = randomUUID();
    const headers = (): Record<string, string> => ({
      'Idempotency-Key': randomUUID(),
    });
    const as = serviceToken(subOf(aliceToken));
    await api(
      t.baseUrl,
      'POST',
      '/internal/v1/holds',
      as,
      {
        holdId,
        accountId: aliceWallet,
        amount: '30.00',
        currency: 'USD',
        expiresInSeconds: 600,
        reference: `transfer:${holdId}`,
      },
      headers(),
    );
    const capture = await api(
      t.baseUrl,
      'POST',
      `/internal/v1/holds/${holdId}/capture`,
      as,
      { toAccountId: bobWallet },
      headers(),
    );
    expect(capture.status).toBe(200);
    // An open hold stays in the books, too.
    const open = randomUUID();
    await api(
      t.baseUrl,
      'POST',
      '/internal/v1/holds',
      as,
      {
        holdId: open,
        accountId: aliceWallet,
        amount: '10.00',
        currency: 'USD',
        expiresInSeconds: 600,
        reference: `transfer:${open}`,
      },
      headers(),
    );
    return { aliceWallet, bobWallet, aliceToken };
  }

  // ------------------------------------------------------------ access

  describe('access control', () => {
    it('rejects a missing token (401)', async () => {
      const res = await api(t.baseUrl, 'GET', '/admin/v1/reconciliation');
      expect(res.status).toBe(401);
    });

    it('rejects a regular user (403)', async () => {
      const user = await registerUser(t.baseUrl);
      expect((await report('', user)).status).toBe(403);
    });

    it('rejects a service token (401)', async () => {
      const res = await report('', serviceToken(randomUUID()));
      expect(res.status).toBe(401);
    });

    it('does not let a user grant themselves the admin role on register', async () => {
      const res = await api(t.baseUrl, 'POST', '/auth/register', undefined, {
        email: `x-${randomUUID()}@example.com`,
        password: 'password123',
        role: 'admin',
      });
      expect(res.status).toBe(400);
    });
  });

  // ------------------------------------------------------------ report

  describe('consistent books', () => {
    it('reports zero net per currency, a clean rebuild and agrees with the test oracle', async () => {
      await activity();
      const res = await report();
      expect(res.status).toBe(200);
      expect(res.body.consistent).toBe(true);
      expect(res.body.zeroSum.ok).toBe(true);
      expect(res.body.zeroSum.unbalancedEntries).toEqual([]);
      const usd = res.body.zeroSum.currencies.find(
        (c: { currency: string }) => c.currency === 'USD',
      );
      expect(usd.netMinor).toBe('0');
      expect(usd.creditsMinor).toBe(usd.debitsMinor);
      expect(Number(usd.postings)).toBeGreaterThan(0);
      expect(res.body.rebuild).toMatchObject({
        ok: true,
        mismatches: [],
        truncated: false,
      });
      expect(res.body.rebuild.accountsChecked).toBeGreaterThan(2);
      expect(res.body.rebuild.eventsReplayed).toBeGreaterThan(5);
      expect(await reconcile(ds)).toEqual([]);
    });

    it('stays consistent while the ledger takes parallel writes (one snapshot)', async () => {
      const a = await registerUser(t.baseUrl);
      const walletId = await createWallet(t.baseUrl, a, 1000);
      let stop = false;
      const writer = (async () => {
        while (!stop) {
          await Promise.all(
            Array.from({ length: 5 }, () =>
              api(
                t.baseUrl,
                'POST',
                `/wallets/${walletId}/deposit`,
                a,
                { amount: '1.00' },
                { 'Idempotency-Key': randomUUID() },
              ),
            ),
          );
        }
      })();
      try {
        for (let i = 0; i < 12; i++) {
          const res = await report();
          expect(res.status).toBe(200);
          expect(res.body.consistent).toBe(true);
        }
      } finally {
        stop = true;
        await writer;
      }
    });

    it('limits the zero-sum to the period, half-open [from, to)', async () => {
      await activity();
      const future = new Date(Date.now() + 3_600_000).toISOString();
      const none = await report(`?from=${encodeURIComponent(future)}`);
      expect(none.status).toBe(200);
      expect(none.body.zeroSum.currencies).toEqual([]);
      expect(none.body.consistent).toBe(true);
      // The rebuild always covers the whole history, whatever the period.
      expect(none.body.rebuild.accountsChecked).toBeGreaterThan(0);

      const past = new Date(Date.now() - 3_600_000).toISOString();
      const all = await report(
        `?from=${encodeURIComponent(past)}&to=${encodeURIComponent(future)}`,
      );
      expect(all.body.zeroSum.currencies.length).toBeGreaterThan(0);
    });

    it.each([
      ['an unparsable date', '?from=yesterday'],
      ['from after to', '?from=2030-01-02T00:00:00Z&to=2030-01-01T00:00:00Z'],
      [
        'from equal to to',
        '?from=2030-01-01T00:00:00Z&to=2030-01-01T00:00:00Z',
      ],
      ['an unknown parameter', '?currency=USD'],
    ])('answers 400 for %s', async (_name, query) => {
      expect((await report(query)).status).toBe(400);
    });

    it('pages long streams: tiny page size gives the same clean result and event count', async () => {
      await activity();
      const service = t.app.get(ReconciliationService, { strict: false });
      const normal = await service.run();
      const internals = service as unknown as { eventsPerPage: number };
      const original = internals.eventsPerPage;
      internals.eventsPerPage = 2;
      try {
        const paged = await service.run();
        expect(paged.consistent).toBe(true);
        expect(paged.rebuild.eventsReplayed).toBe(
          normal.rebuild.eventsReplayed,
        );
        expect(paged.rebuild.accountsChecked).toBe(
          normal.rebuild.accountsChecked,
        );
      } finally {
        internals.eventsPerPage = original;
      }
    });

    it('allows one run at a time across instances (409 while the advisory lock is held)', async () => {
      const service = t.app.get(ReconciliationService, { strict: false });
      // Another "instance": a separate connection holding the same lock.
      const other = ds.createQueryRunner();
      await other.connect();
      try {
        await other.query(
          `SELECT pg_advisory_lock(hashtext('ledger-reconciliation'))`,
        );
        await expect(service.run()).rejects.toMatchObject({ status: 409 });
      } finally {
        await other.query(
          `SELECT pg_advisory_unlock(hashtext('ledger-reconciliation'))`,
        );
        await other.release();
      }
      await expect(service.run()).resolves.toMatchObject({ consistent: true });
    });

    it('allows one run at a time per instance (409 for the second)', async () => {
      const service = t.app.get(ReconciliationService, { strict: false });
      const first = service.run();
      await expect(service.run()).rejects.toMatchObject({ status: 409 });
      await first;
      await expect(service.run()).resolves.toMatchObject({ consistent: true });
    });
  });

  // --------------------------------------------------- tampering (restored)

  describe('detects corruption', () => {
    /** Runs `corrupt`, expects an inconsistent report mentioning `needle`, always restores. */
    async function expectDetected(
      corrupt: () => Promise<void>,
      restore: () => Promise<void>,
      needle: string,
    ) {
      await corrupt();
      try {
        const res = await report();
        expect(res.status).toBe(200);
        expect(res.body.consistent).toBe(false);
        expect(res.body.rebuild.mismatches.join('\n')).toContain(needle);
      } finally {
        await restore();
      }
      expect((await report()).body.consistent).toBe(true);
    }

    it('a balance that was edited directly', async () => {
      const { aliceWallet } = await activity();
      await expectDetected(
        () =>
          ds
            .query(
              `UPDATE "account_balances" SET "posted_minor" = "posted_minor" + 1 WHERE "account_id" = $1`,
              [aliceWallet],
            )
            .then(() => undefined),
        () =>
          ds
            .query(
              `UPDATE "account_balances" SET "posted_minor" = "posted_minor" - 1 WHERE "account_id" = $1`,
              [aliceWallet],
            )
            .then(() => undefined),
        `${aliceWallet}: posted`,
      );
    });

    it('a held amount, a status and a stream version that drifted', async () => {
      const { bobWallet } = await activity();
      await expectDetected(
        () =>
          ds
            .query(
              `UPDATE "account_balances" SET "status" = 'blocked', "stream_version" = "stream_version" + 1 WHERE "account_id" = $1`,
              [bobWallet],
            )
            .then(() => undefined),
        () =>
          ds
            .query(
              `UPDATE "account_balances" SET "status" = 'active', "stream_version" = "stream_version" - 1 WHERE "account_id" = $1`,
              [bobWallet],
            )
            .then(() => undefined),
        `${bobWallet}: status`,
      );
    });

    it('an open hold row that was closed behind the ledger back', async () => {
      const { aliceWallet } = await activity();
      const [{ hold_id: holdId }] = await ds.query(
        `SELECT "hold_id" FROM "holds" WHERE "account_id" = $1 AND "status" = 'active' LIMIT 1`,
        [aliceWallet],
      );
      await expectDetected(
        () =>
          ds
            .query(
              `UPDATE "holds" SET "status" = 'released' WHERE "hold_id" = $1`,
              [holdId],
            )
            .then(() => undefined),
        () =>
          ds
            .query(
              `UPDATE "holds" SET "status" = 'active' WHERE "hold_id" = $1`,
              [holdId],
            )
            .then(() => undefined),
        `${aliceWallet}: active holds`,
      );
    });

    it('an unbalanced journal entry (database trigger bypassed)', async () => {
      const { bobWallet } = await activity();
      // The first event of an account carries no posting; give it a lone one.
      const [{ global_position: position }] = await ds.query(
        `SELECT "global_position"::text AS "global_position" FROM "events"
         WHERE "stream_id" = $1 AND "stream_version" = 1`,
        [bobWallet],
      );
      const entryId = randomUUID();
      const q = ds.createQueryRunner();
      await q.connect();
      try {
        await q.query(`ALTER TABLE "postings" DISABLE TRIGGER USER`);
        await q.query(
          `INSERT INTO "postings" ("global_position", "entry_id", "account_id", "currency", "amount_minor")
           VALUES ($1, $2, $3, 'USD', 100)`,
          [position, entryId, bobWallet],
        );
        await q.query(`ALTER TABLE "postings" ENABLE TRIGGER USER`);

        const res = await report();
        expect(res.body.consistent).toBe(false);
        expect(res.body.zeroSum.ok).toBe(false);
        expect(res.body.zeroSum.unbalancedEntries).toEqual([
          { entryId, currency: 'USD', netMinor: '100' },
        ]);
        const usd = res.body.zeroSum.currencies.find(
          (c: { currency: string }) => c.currency === 'USD',
        );
        expect(usd.netMinor).toBe('100');
        // The rebuild catches it from the other side: postings sum != posted.
        expect(res.body.rebuild.mismatches.join('\n')).toContain(
          `${bobWallet}: postings sum`,
        );
      } finally {
        await q.query(`ALTER TABLE "postings" DISABLE TRIGGER USER`);
        await q.query(`DELETE FROM "postings" WHERE "entry_id" = $1`, [
          entryId,
        ]);
        await q.query(`ALTER TABLE "postings" ENABLE TRIGGER USER`);
        await q.release();
      }
      expect((await report()).body.consistent).toBe(true);
    });
  });
});

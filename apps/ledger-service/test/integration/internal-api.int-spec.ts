import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { SERVICE_TOKEN } from '../../src/auth/token-keys';
import { blockAccount } from '../../src/ledger/domain';
import { HoldExpiryWorker } from '../../src/ledger/hold-expiry.worker';
import { LedgerStore } from '../../src/ledger/infrastructure/ledger-store';
import { generateTestKeyPair } from '../support/keys';
import {
  api,
  ApiResponse,
  createTestApp,
  createWallet,
  registerUser,
  TestApp,
} from './helpers';
import { reconcile } from './reconcile';

/**
 * Internal ledger API for the transfer saga (ADR 0004/0005) on a real
 * Postgres: service-token auth, ownership by `act.sub`, holds, outcome-
 * idempotent release, capture as one zero-sum entry (incl. FX), and races
 * between capture and release.
 */
describe('Internal ledger API (integration)', () => {
  let t: TestApp;
  let ds: DataSource;
  const jwt = new JwtService();

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.app.get(DataSource);
  });
  afterAll(async () => {
    await t?.app.close();
  });

  // ------------------------------------------------------------ helpers

  function serviceToken(
    userId: string,
    opts: {
      key?: ReturnType<typeof generateTestKeyPair>;
      lifetime?: number;
      claims?: Record<string, unknown>;
    } = {},
  ): string {
    const key = opts.key ?? t.keys.service;
    const iat = Math.floor(Date.now() / 1000);
    return jwt.sign(
      {
        act: { sub: userId },
        iat,
        exp: iat + (opts.lifetime ?? 60),
        jti: randomUUID(),
        ...opts.claims,
      },
      {
        privateKey: key.privateKey,
        algorithm: 'ES256',
        keyid: key.kid,
        issuer: SERVICE_TOKEN.issuer,
        audience: SERVICE_TOKEN.audience,
        subject: SERVICE_TOKEN.subject,
      },
    );
  }

  function call(
    userId: string,
    path: string,
    body: unknown,
    key: string | null = randomUUID(),
    token = serviceToken(userId),
  ): Promise<ApiResponse> {
    return api(
      t.baseUrl,
      'POST',
      `/internal/v1${path}`,
      token,
      body,
      key === null ? {} : { 'Idempotency-Key': key },
    );
  }

  const subOf = (accessToken: string): string =>
    jwt.decode<{ sub: string }>(accessToken).sub;

  /** A user with a USD wallet holding `amount` (major units). */
  async function funded(amount: number) {
    const token = await registerUser(t.baseUrl);
    return {
      userId: subOf(token),
      walletId: await createWallet(t.baseUrl, token, amount),
      token,
    };
  }

  function hold(
    owner: { userId: string; walletId: string },
    amount: string,
    holdId = randomUUID(),
    key: string | null = randomUUID(),
  ) {
    return call(
      owner.userId,
      '/holds',
      {
        holdId,
        accountId: owner.walletId,
        amount,
        currency: 'USD',
        expiresInSeconds: 600,
        reference: `transfer:${holdId}`,
      },
      key,
    );
  }

  async function wallet(owner: { token: string; walletId: string }) {
    return (
      await api(t.baseUrl, 'GET', `/wallets/${owner.walletId}`, owner.token)
    ).body;
  }

  async function holdStatus(holdId: string): Promise<string> {
    const [row] = await ds.query(
      `SELECT "status" FROM "holds" WHERE "hold_id" = $1`,
      [holdId],
    );
    return row.status;
  }

  // ------------------------------------------------------------ auth

  describe('service token guard', () => {
    it.each<[string, (userId: string) => string | undefined]>([
      ['no token', () => undefined],
      [
        'a token signed by another key',
        (u) => serviceToken(u, { key: generateTestKeyPair() }),
      ],
      ['a lifetime above 300 s', (u) => serviceToken(u, { lifetime: 301 })],
      ['a non-UUID act.sub', () => serviceToken('not-a-uuid')],
      ['no act claim', (u) => serviceToken(u, { claims: { act: undefined } })],
      [
        'an iat far in the future',
        (u) =>
          serviceToken(u, {
            claims: {
              iat: Math.floor(Date.now() / 1000) + 3600,
              exp: Math.floor(Date.now() / 1000) + 3660,
            },
          }),
      ],
    ])('rejects %s with 401', async (_name, make) => {
      const owner = await funded(10);
      const res = await api(
        t.baseUrl,
        'POST',
        '/internal/v1/holds',
        make(owner.userId),
        {},
        {
          'Idempotency-Key': randomUUID(),
        },
      );
      expect(res.status).toBe(401);
    });

    it('rejects a user access token on the internal API', async () => {
      const owner = await funded(10);
      const res = await call(
        owner.userId,
        '/holds',
        {},
        randomUUID(),
        owner.token,
      );
      expect(res.status).toBe(401);
    });

    it('requires an Idempotency-Key on money commands', async () => {
      const owner = await funded(10);
      const res = await hold(owner, '1.00', randomUUID(), null);
      expect(res.status).toBe(400);
    });
  });

  // ------------------------------------------------------------ holds

  describe('holds', () => {
    it('reserves money: available drops, posted balance stays', async () => {
      const owner = await funded(100);
      const res = await hold(owner, '30.00');
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        status: 'active',
        amount: '30.00',
        currency: 'USD',
      });
      expect(await wallet(owner)).toMatchObject({
        balance: '100.00',
        available: '70.00',
        held: '30.00',
      });
    });

    it('answers 404 for a hold on a wallet the acting user does not own', async () => {
      const owner = await funded(100);
      const intruder = await funded(0);
      const res = await call(intruder.userId, '/holds', {
        holdId: randomUUID(),
        accountId: owner.walletId,
        amount: '1.00',
        currency: 'USD',
        expiresInSeconds: 600,
        reference: 'transfer:x',
      });
      expect(res.status).toBe(404);
      expect(await wallet(owner)).toMatchObject({ held: '0.00' });
    });

    it('rejects a hold above the available amount', async () => {
      const owner = await funded(10);
      const res = await hold(owner, '10.01');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('INSUFFICIENT_FUNDS');
    });

    it('never reserves more than available under 20 parallel holds', async () => {
      const owner = await funded(100);
      const results = await Promise.all(
        Array.from({ length: 20 }, () => hold(owner, '15.00')),
      );
      const ok = results.filter((r) => r.status === 201).length;
      expect(ok).toBe(6); // 6 × 15.00 = 90.00 ≤ 100.00 < 7 × 15.00
      for (const r of results) expect([201, 400, 409]).toContain(r.status);
      const w = await wallet(owner);
      expect(w.held).toBe('90.00');
      expect(w.available).toBe('10.00');
    });

    it('replays the same key and rejects the key with another body', async () => {
      const owner = await funded(100);
      const key = randomUUID();
      const holdId = randomUUID();
      const first = await hold(owner, '10.00', holdId, key);
      const again = await hold(owner, '10.00', holdId, key);
      expect(again.status).toBe(201);
      expect(again.body).toEqual(first.body);
      expect(again.headers.get('idempotent-replayed')).toBe('true');
      const other = await hold(owner, '11.00', holdId, key);
      expect(other.status).toBe(422);
      expect(await wallet(owner)).toMatchObject({ held: '10.00' });
    });

    it('rejects a new key that reuses a hold id', async () => {
      const owner = await funded(100);
      const holdId = randomUUID();
      expect((await hold(owner, '10.00', holdId)).status).toBe(201);
      const dup = await hold(owner, '10.00', holdId);
      expect(dup.status).toBe(409);
      expect(dup.body.error).toBe('HOLD_ALREADY_EXISTS');
    });
  });

  // ------------------------------------------------------------ release

  describe('release', () => {
    it('returns the money and is a no-op success when repeated with a new key', async () => {
      const owner = await funded(100);
      const holdId = randomUUID();
      await hold(owner, '40.00', holdId);
      const first = await call(owner.userId, `/holds/${holdId}/release`, {
        reason: 'saga_compensation',
      });
      expect(first.status).toBe(200);
      expect(first.body).toEqual({ holdId, status: 'released' });
      const second = await call(owner.userId, `/holds/${holdId}/release`, {
        reason: 'saga_compensation',
      });
      expect(second.status).toBe(200);
      expect(second.body).toEqual({ holdId, status: 'released' });
      expect(await wallet(owner)).toMatchObject({
        balance: '100.00',
        available: '100.00',
        held: '0.00',
      });
      const [{ count }] = await ds.query(
        `SELECT count(*)::int AS count FROM events WHERE stream_id = $1 AND type = 'HoldReleased'`,
        [owner.walletId],
      );
      expect(count).toBe(1);
    });

    it('answers 404 for a foreign or unknown hold', async () => {
      const owner = await funded(100);
      const intruder = await funded(0);
      const holdId = randomUUID();
      await hold(owner, '40.00', holdId);
      expect(
        (
          await call(intruder.userId, `/holds/${holdId}/release`, {
            reason: 'saga_timeout',
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await call(owner.userId, `/holds/${randomUUID()}/release`, {
            reason: 'saga_timeout',
          })
        ).status,
      ).toBe(404);
      expect(await holdStatus(holdId)).toBe('active');
    });
  });

  // ------------------------------------------------------------ capture

  describe('capture', () => {
    it('moves the held money to the recipient in one entry and stays reconciled', async () => {
      const alice = await funded(100);
      const bob = await funded(0);
      const holdId = randomUUID();
      await hold(alice, '25.00', holdId);
      const res = await call(alice.userId, `/holds/${holdId}/capture`, {
        toAccountId: bob.walletId,
      });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        status: 'captured',
        debited: {
          accountId: alice.walletId,
          amount: '25.00',
          currency: 'USD',
        },
        credited: { accountId: bob.walletId, amount: '25.00', currency: 'USD' },
      });
      expect(await wallet(alice)).toMatchObject({
        balance: '75.00',
        available: '75.00',
        held: '0.00',
      });
      expect(await wallet(bob)).toMatchObject({ balance: '25.00' });
      const postings = await ds.query(
        `SELECT account_id, amount_minor::text AS amount FROM postings WHERE entry_id = $1 ORDER BY amount_minor`,
        [res.body.entryId],
      );
      expect(postings).toEqual([
        { account_id: alice.walletId, amount: '-2500' },
        { account_id: bob.walletId, amount: '2500' },
      ]);
      expect(await reconcile(ds)).toEqual([]);
    });

    it('converts currencies through the fx accounts with zero per currency', async () => {
      const alice = await funded(100);
      const bobUser = await registerUser(t.baseUrl);
      const resolved = await call(
        subOf(bobUser),
        '/accounts/resolve',
        { userId: subOf(bobUser), currency: 'UAH' },
        null,
      );
      expect(resolved.status).toBe(200);
      expect(resolved.body).toMatchObject({
        currency: 'UAH',
        ownerId: subOf(bobUser),
        status: 'active',
      });

      const holdId = randomUUID();
      await hold(alice, '50.00', holdId);
      const res = await call(alice.userId, `/holds/${holdId}/capture`, {
        toAccountId: resolved.body.accountId,
        credit: { amount: '2062.50', currency: 'UAH' },
        fx: { rate: '41.25', quoteId: randomUUID() },
      });
      expect(res.status).toBe(200);
      expect(res.body.credited).toEqual({
        accountId: resolved.body.accountId,
        amount: '2062.50',
        currency: 'UAH',
      });
      const sums = await ds.query(
        `SELECT currency, sum(amount_minor)::text AS total, count(*)::int AS n
         FROM postings WHERE entry_id = $1 GROUP BY currency ORDER BY currency`,
        [res.body.entryId],
      );
      expect(sums).toEqual([
        { currency: 'UAH', total: '0', n: 2 },
        { currency: 'USD', total: '0', n: 2 },
      ]);
      const [meta] = await ds.query(
        `SELECT metadata FROM events WHERE stream_id = $1 AND type = 'HoldCaptured'`,
        [alice.walletId],
      );
      expect(meta.metadata).toMatchObject({
        actor: { type: 'service' },
        onBehalfOf: alice.userId,
        fx: { rate: '41.25' },
      });
      expect(await reconcile(ds)).toEqual([]);
    });

    it('keeps the hold active when the recipient is blocked, so the saga can release it', async () => {
      const alice = await funded(100);
      const bob = await funded(0);
      await t.app.get(LedgerStore).execute({
        lock: [bob.walletId],
        metadata: { actor: { type: 'system', id: 'test' } },
        decide: (uow) => {
          uow.append(
            bob.walletId,
            blockAccount(uow.require(bob.walletId), 'test'),
          );
          return { status: 200, body: null };
        },
      });
      const holdId = randomUUID();
      await hold(alice, '25.00', holdId);
      const res = await call(alice.userId, `/holds/${holdId}/capture`, {
        toAccountId: bob.walletId,
      });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('ACCOUNT_BLOCKED');
      expect(await holdStatus(holdId)).toBe('active');
      const released = await call(alice.userId, `/holds/${holdId}/release`, {
        reason: 'saga_compensation',
      });
      expect(released.status).toBe(200);
      expect(await wallet(alice)).toMatchObject({
        balance: '100.00',
        available: '100.00',
      });
    });

    it('replays a retried capture and never reports a captured hold as released', async () => {
      const alice = await funded(100);
      const bob = await funded(0);
      const holdId = randomUUID();
      await hold(alice, '25.00', holdId);
      const key = randomUUID();
      const first = await call(
        alice.userId,
        `/holds/${holdId}/capture`,
        { toAccountId: bob.walletId },
        key,
      );
      const retry = await call(
        alice.userId,
        `/holds/${holdId}/capture`,
        { toAccountId: bob.walletId },
        key,
      );
      expect(retry.status).toBe(200);
      expect(retry.body).toEqual(first.body);
      const release = await call(alice.userId, `/holds/${holdId}/release`, {
        reason: 'saga_timeout',
      });
      expect(release.status).toBe(409);
      expect(release.body.error).toBe('HOLD_ALREADY_CAPTURED');
      expect(await wallet(bob)).toMatchObject({ balance: '25.00' });
    });

    it('lets exactly one of a parallel capture and release win, and money is conserved', async () => {
      for (let round = 0; round < 5; round++) {
        const alice = await funded(100);
        const bob = await funded(0);
        const holdId = randomUUID();
        await hold(alice, '25.00', holdId);
        const [capture, release] = await Promise.all([
          call(alice.userId, `/holds/${holdId}/capture`, {
            toAccountId: bob.walletId,
          }),
          call(alice.userId, `/holds/${holdId}/release`, {
            reason: 'saga_timeout',
          }),
        ]);
        const a = await wallet(alice);
        const b = await wallet(bob);
        if (capture.status === 200) {
          expect(release.status).toBe(409);
          expect([a.balance, b.balance]).toEqual(['75.00', '25.00']);
        } else {
          expect(capture.status).toBe(409);
          expect(capture.body.error).toBe('HOLD_NOT_ACTIVE');
          expect(release.status).toBe(200);
          expect([a.balance, b.balance]).toEqual(['100.00', '0.00']);
        }
        expect(a.held).toBe('0.00');
      }
      expect(await reconcile(ds)).toEqual([]);
    });

    it('rejects capture by a user who does not own the hold', async () => {
      const alice = await funded(100);
      const mallory = await funded(0);
      const holdId = randomUUID();
      await hold(alice, '25.00', holdId);
      const res = await call(mallory.userId, `/holds/${holdId}/capture`, {
        toAccountId: mallory.walletId,
      });
      expect(res.status).toBe(404);
      expect(await holdStatus(holdId)).toBe('active');
      expect(await wallet(mallory)).toMatchObject({ balance: '0.00' });
    });
  });

  // ------------------------------------------------------------ expiry job

  describe('hold expiry job', () => {
    const afterDeadline = () => new Date(Date.now() + 3_600_000);
    const worker = () => t.app.get(HoldExpiryWorker, { strict: false });

    /** Moves a hold's deadline into the past (the API enforces a 30 s minimum). */
    async function makeOverdue(holdId: string) {
      await ds.query(
        `UPDATE "holds" SET "expires_at" = now() - interval '1 second'
         WHERE "hold_id" = $1`,
        [holdId],
      );
    }

    it('frees overdue holds, leaves live ones, and the books reconcile', async () => {
      const owner = await funded(100);
      const overdue = randomUUID();
      const live = randomUUID();
      await hold(owner, '30.00', overdue);
      await hold(owner, '20.00', live);
      await makeOverdue(overdue);

      const run = await worker().runOnce();
      expect(run).toMatchObject({ expired: 1, failed: 0 });
      expect(await holdStatus(overdue)).toBe('expired');
      expect(await holdStatus(live)).toBe('active');
      // Posted balance untouched, only the live 20.00 is still reserved.
      expect(await wallet(owner)).toMatchObject({
        balance: '100.00',
        held: '20.00',
      });
      const [{ n }] = await ds.query(
        `SELECT count(*)::int AS n FROM "events"
         WHERE "type" = 'HoldExpired' AND "stream_id" = $1`,
        [owner.walletId],
      );
      expect(n).toBe(1);
      expect(await reconcile(ds)).toEqual([]);
    });

    it('is idempotent: a second run, even in parallel, changes nothing', async () => {
      const owner = await funded(50);
      const holdId = randomUUID();
      await hold(owner, '10.00', holdId);
      await makeOverdue(holdId);
      // Overlapping calls share one run (a === b); a later run finds nothing.
      await Promise.all([worker().runOnce(), worker().runOnce()]);
      await worker().runOnce();
      const [{ n }] = await ds.query(
        `SELECT count(*)::int AS n FROM "events" WHERE "type" = 'HoldExpired'
         AND "payload"->>'holdId' = $1`,
        [holdId],
      );
      expect(n).toBe(1);
      expect(await wallet(owner)).toMatchObject({ held: '0.00' });
    });

    it('makes the money spendable again and emits one balance update', async () => {
      const owner = await funded(10);
      const holdId = randomUUID();
      await hold(owner, '10.00', holdId);
      expect((await hold(owner, '1.00')).status).toBe(400); // fully reserved
      await makeOverdue(holdId);
      await worker().runOnce();
      expect((await hold(owner, '10.00')).status).toBe(201);
      const rows = await ds.query(
        `SELECT payload FROM "outbox"
         WHERE payload->>'accountId' = $1 AND payload->'causes' @> '[{"type":"HoldExpired"}]'`,
        [owner.walletId],
      );
      expect(rows).toHaveLength(1);
    });

    it('refuses capture of an expired hold; release stays a no-op 200', async () => {
      const alice = await funded(100);
      const bob = await funded(0);
      const holdId = randomUUID();
      await hold(alice, '25.00', holdId);
      await makeOverdue(holdId);
      await worker().runOnce();
      const capture = await call(alice.userId, `/holds/${holdId}/capture`, {
        toAccountId: bob.walletId,
      });
      expect(capture.status).toBe(409);
      expect(capture.body.error).toBe('HOLD_NOT_ACTIVE');
      const release = await call(alice.userId, `/holds/${holdId}/release`, {
        reason: 'saga_timeout',
      });
      expect(release.status).toBe(200);
      expect(release.body.status).toBe('expired');
      expect(await wallet(bob)).toMatchObject({ balance: '0.00' });
    });

    it('never closes a captured or released hold', async () => {
      const alice = await funded(100);
      const bob = await funded(0);
      const captured = randomUUID();
      const released = randomUUID();
      await hold(alice, '10.00', captured);
      await hold(alice, '5.00', released);
      expect(
        (
          await call(alice.userId, `/holds/${captured}/capture`, {
            toAccountId: bob.walletId,
          })
        ).status,
      ).toBe(200);
      await call(alice.userId, `/holds/${released}/release`, {
        reason: 'saga_compensation',
      });
      // Even a clock far in the future cannot reopen or re-close them.
      // (Other tests' live holds may expire here; only ours must stay put.)
      await worker().runOnce(afterDeadline());
      expect(await holdStatus(captured)).toBe('captured');
      expect(await holdStatus(released)).toBe('released');
      expect(await wallet(bob)).toMatchObject({ balance: '10.00' });
      expect(await reconcile(ds)).toEqual([]);
    });

    it('lets exactly one of a parallel capture and expiry win, and money is conserved', async () => {
      // The job runs with a clock past the deadline while the hold is still
      // live for the capture, so either order is legitimate: whoever takes
      // the account lock first wins.
      const winners = { capture: 0, expiry: 0 };
      for (let round = 0; round < 10; round++) {
        const alice = await funded(100);
        const bob = await funded(0);
        const holdId = randomUUID();
        await hold(alice, '25.00', holdId);
        const [capture] = await Promise.all([
          call(alice.userId, `/holds/${holdId}/capture`, {
            toAccountId: bob.walletId,
          }),
          worker().runOnce(afterDeadline()),
        ]);
        const a = await wallet(alice);
        const b = await wallet(bob);
        if (capture.status === 200) {
          winners.capture++;
          expect(await holdStatus(holdId)).toBe('captured');
          expect([a.balance, b.balance]).toEqual(['75.00', '25.00']);
        } else {
          winners.expiry++;
          expect(capture.status).toBe(409);
          expect(capture.body.error).toBe('HOLD_NOT_ACTIVE');
          expect(await holdStatus(holdId)).toBe('expired');
          expect([a.balance, b.balance]).toEqual(['100.00', '0.00']);
        }
        expect(a.held).toBe('0.00');
      }
      expect(winners.capture + winners.expiry).toBe(10);
      expect(await reconcile(ds)).toEqual([]);
    });

    it('lets exactly one of a parallel release and expiry win', async () => {
      for (let round = 0; round < 5; round++) {
        const owner = await funded(40);
        const holdId = randomUUID();
        await hold(owner, '15.00', holdId);
        const [release] = await Promise.all([
          call(owner.userId, `/holds/${holdId}/release`, {
            reason: 'saga_timeout',
          }),
          worker().runOnce(afterDeadline()),
        ]);
        // Either way the user ends with the money free and one closing event.
        expect(release.status).toBe(200);
        expect(['released', 'expired']).toContain(await holdStatus(holdId));
        expect(await wallet(owner)).toMatchObject({
          balance: '40.00',
          held: '0.00',
        });
        const [{ n }] = await ds.query(
          `SELECT count(*)::int AS n FROM "events"
           WHERE "type" IN ('HoldReleased','HoldExpired') AND "payload"->>'holdId' = $1`,
          [holdId],
        );
        expect(n).toBe(1);
      }
      expect(await reconcile(ds)).toEqual([]);
    });

    it('expires holds in batches larger than one', async () => {
      const owner = await funded(100);
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      for (const id of ids) await hold(owner, '1.00', id);
      for (const id of ids) await makeOverdue(id);
      const run = await worker().runOnce();
      expect(run.expired).toBe(3);
      expect(await wallet(owner)).toMatchObject({ held: '0.00' });
    });
  });

  // Fixes from the step-4 money-safety / security reviews.
  describe('review fixes', () => {
    it('rejects a converted credit that does not match the stated rate', async () => {
      const alice = await funded(100);
      const bobUser = await registerUser(t.baseUrl);
      const bob = await call(
        subOf(bobUser),
        '/accounts/resolve',
        { userId: subOf(bobUser), currency: 'UAH' },
        null,
      );
      const holdId = randomUUID();
      await hold(alice, '50.00', holdId);
      const res = await call(alice.userId, `/holds/${holdId}/capture`, {
        toAccountId: bob.body.accountId,
        credit: { amount: '50.00', currency: 'UAH' }, // rate ignored by the caller
        fx: { rate: '41.25', quoteId: randomUUID() },
      });
      expect(res.status).toBe(422);
      expect(res.body.error).toBe('FX_AMOUNT_MISMATCH');
      expect(await holdStatus(holdId)).toBe('active');
    });

    it.each([
      [
        'credit null with fx',
        { credit: null, fx: { rate: '1', quoteId: randomUUID() } },
      ],
      [
        'fx as an empty array',
        { credit: { amount: '1.00', currency: 'EUR' }, fx: [] },
      ],
      [
        'credit as an array',
        {
          credit: [{ amount: '1.00', currency: 'EUR' }],
          fx: { rate: '1', quoteId: randomUUID() },
        },
      ],
    ])('rejects a capture body with %s (400)', async (_name, extra) => {
      const alice = await funded(100);
      const bob = await funded(0);
      const holdId = randomUUID();
      await hold(alice, '10.00', holdId);
      const res = await call(alice.userId, `/holds/${holdId}/capture`, {
        toAccountId: bob.walletId,
        ...extra,
      });
      expect(res.status).toBe(400);
      expect(await holdStatus(holdId)).toBe('active');
    });

    it.each([
      ['userId null', { userId: null }],
      ['email null', { email: null }],
      ['both null', { userId: null, email: null }],
      ['neither', {}],
    ])('never resolves an arbitrary user (%s → 400)', async (_name, who) => {
      const caller = await funded(0);
      const res = await call(
        caller.userId,
        '/accounts/resolve',
        { ...who, currency: 'EUR' },
        null,
      );
      expect(res.status).toBe(400);
    });

    it('replays a release retried with the same key but another reason', async () => {
      const owner = await funded(100);
      const holdId = randomUUID();
      await hold(owner, '10.00', holdId);
      const key = randomUUID();
      const first = await call(
        owner.userId,
        `/holds/${holdId}/release`,
        { reason: 'saga_compensation' },
        key,
      );
      const retry = await call(
        owner.userId,
        `/holds/${holdId}/release`,
        { reason: 'saga_timeout' },
        key,
      );
      expect(first.status).toBe(200);
      expect(retry.status).toBe(200);
      expect(retry.headers.get('idempotent-replayed')).toBe('true');
    });

    it('answers 409, not 500, when parallel holds race for one hold id on two wallets', async () => {
      for (let round = 0; round < 5; round++) {
        const a = await funded(10);
        const b = await funded(10);
        const holdId = randomUUID();
        const results = await Promise.all([
          hold(a, '1.00', holdId),
          hold(b, '1.00', holdId),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
        expect(results.find((r) => r.status === 409)?.body.error).toBe(
          'HOLD_ALREADY_EXISTS',
        );
      }
    });
  });

  describe('account resolve', () => {
    it('finds a user by email, opens the wallet once, and hides unknown users', async () => {
      const email = `resolve-${randomUUID()}@example.com`;
      const reg = await api(t.baseUrl, 'POST', '/auth/register', undefined, {
        email,
        password: 'password123',
      });
      const caller = subOf(reg.body.accessToken);
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          call(caller, '/accounts/resolve', { email, currency: 'EUR' }, null),
        ),
      );
      expect(new Set(results.map((r) => r.body.accountId)).size).toBe(1);
      const unknown = await call(
        caller,
        '/accounts/resolve',
        { email: `nobody-${randomUUID()}@example.com`, currency: 'EUR' },
        null,
      );
      expect(unknown.status).toBe(404);
      const both = await call(
        caller,
        '/accounts/resolve',
        { email, userId: caller, currency: 'EUR' },
        null,
      );
      expect(both.status).toBe(400);
    });
  });
});

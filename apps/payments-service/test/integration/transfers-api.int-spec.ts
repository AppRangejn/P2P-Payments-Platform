import { randomUUID } from 'crypto';
import { TestApp, api, createTestApp } from './helpers';

const ALICE = '11111111-1111-4111-8111-111111111111';
const MALLORY = '22222222-2222-4222-8222-222222222222';

const body = (over: Record<string, unknown> = {}) => ({
  fromWalletId: randomUUID(),
  toWalletIdentifier: 'bob@example.com',
  amount: '10.00',
  currency: 'USD',
  ...over,
});

describe('transfers API (real Postgres)', () => {
  let t: TestApp;
  let alice: string;
  let mallory: string;

  beforeAll(async () => {
    t = await createTestApp();
    alice = t.tokenFor(ALICE);
    mallory = t.tokenFor(MALLORY);
  });
  afterAll(() => t.close());
  beforeEach(async () => {
    await t.sql.query('TRUNCATE transfer_steps, transfers, outbox CASCADE');
  });

  const post = (token: string | undefined, b: unknown, key?: string) =>
    api(
      t.baseUrl,
      'POST',
      '/transfers',
      token,
      b,
      key ? { 'Idempotency-Key': key } : {},
    );
  const count = async (table: string): Promise<number> =>
    Number((await t.sql.query(`SELECT count(*)::int AS n FROM ${table}`))[0].n);

  it('creates a transfer: 202, CREATED, Location, one outbox event with headers', async () => {
    const b = body({ amount: '10.50', toCurrency: 'EUR' });
    const res = await api(t.baseUrl, 'POST', '/transfers', alice, b, {
      'Idempotency-Key': 'k-1',
      'X-Correlation-Id': '9b2f1c7e-0000-4000-8000-00000000abcd',
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });
    expect(res.status).toBe(202);
    expect(res.headers.get('location')).toBe(`/transfers/${res.body.id}`);
    expect(res.headers.get('idempotent-replayed')).toBeNull();
    expect(res.body).toMatchObject({
      status: 'processing',
      state: 'CREATED',
      amount: '10.50',
      currency: 'USD',
      failureReason: null,
      credit: null,
      steps: [],
    });
    expect(JSON.stringify(res.body)).not.toContain('k-1');

    const [row] = await t.sql.query(`SELECT * FROM transfers`);
    expect(row.owner_id).toBe(ALICE);
    expect(row.amount_minor).toBe('1050'); // bigint, minor units
    expect(row.to_currency).toBe('EUR');
    // Stored so the background saga can rejoin the request's trace (ADR 0008).
    expect(row.traceparent).toBe(
      '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    );
    expect(new Date(row.deadline_at).getTime()).toBeGreaterThan(Date.now());

    const [ev] = await t.sql.query(`SELECT * FROM outbox`);
    expect(ev).toMatchObject({
      topic: 'payments.events.v1',
      message_key: res.body.id,
      type: 'TransferCreated',
      schema_version: 1,
      published_at: null,
    });
    expect(ev.payload).toMatchObject({
      transferId: res.body.id,
      ownerId: ALICE,
      amount: '10.50',
    });
    expect(JSON.stringify(ev.payload)).not.toContain('bob@example.com');
    expect(ev.headers).toEqual({
      'correlation-id': '9b2f1c7e-0000-4000-8000-00000000abcd',
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
    });
  });

  it('replay: same key and body returns the same transfer, no second row or event', async () => {
    const b = body();
    const first = await post(alice, b, 'k-replay');
    // Differently spelled but equal request (canonical hash) must also replay.
    const second = await post(
      alice,
      { ...b, amount: '10', toWalletIdentifier: ' bob@example.com' },
      'k-replay',
    );
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(second.body.id).toBe(first.body.id);
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect(await count('transfers')).toBe(1);
    expect(await count('outbox')).toBe(1);
  });

  it('same key with a different body is 422 and changes nothing', async () => {
    const b = body();
    const first = await post(alice, b, 'k-422');
    const res = await post(alice, { ...b, amount: '10.01' }, 'k-422');
    expect(res.status).toBe(422);
    expect(await count('transfers')).toBe(1);
    expect(
      (await t.sql.query(`SELECT amount_minor FROM transfers`))[0].amount_minor,
    ).toBe('1000');
    expect(first.status).toBe(202);
  });

  it('50 parallel requests with one key create exactly one transfer and one event', async () => {
    const b = body();
    const results = await Promise.all(
      Array.from({ length: 50 }, () => post(alice, b, 'k-race')),
    );
    expect(new Set(results.map((r) => r.status))).toEqual(new Set([202]));
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    // Exactly one request created it; the other 49 are replays.
    expect(
      results.filter((r) => r.headers.get('idempotent-replayed') === null),
    ).toHaveLength(1);
    expect(await count('transfers')).toBe(1);
    expect(await count('outbox')).toBe(1);
  });

  it('50 parallel requests with one key but different bodies: one wins, the rest 422', async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        post(alice, body({ amount: `${i + 1}.00` }), 'k-race-diff'),
      ),
    );
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(results.filter((r) => r.status === 422)).toHaveLength(49);
    expect(await count('transfers')).toBe(1);
    expect(await count('outbox')).toBe(1);
  });

  it('the same key from another user is a separate transfer (keys are per owner)', async () => {
    const b = body();
    const a = await post(alice, b, 'k-shared');
    const m = await post(mallory, b, 'k-shared');
    expect(a.status).toBe(202);
    expect(m.status).toBe(202);
    expect(m.body.id).not.toBe(a.body.id);
    expect(m.headers.get('idempotent-replayed')).toBeNull();
    expect(await count('transfers')).toBe(2);
  });

  it('missing or malformed Idempotency-Key is 400', async () => {
    expect((await post(alice, body())).status).toBe(400);
    expect((await post(alice, body(), 'has space')).status).toBe(400);
    expect(await count('transfers')).toBe(0);
  });

  it.each([
    ['number amount (starter contract)', { amount: 10 }],
    ['too many decimals', { amount: '1.001' }],
    ['zero', { amount: '0.00' }],
    ['above the limit', { amount: '1000000000.01' }],
    ['unknown currency', { currency: 'XXX' }],
    ['non-email recipient', { toWalletIdentifier: 'bob' }],
    ['owner smuggled in the body', { ownerId: MALLORY }],
  ])('rejects %s with 400', async (_name, over) => {
    const res = await post(alice, body(over), `k-${randomUUID()}`);
    expect(res.status).toBe(400);
    expect(await count('transfers')).toBe(0);
    expect(await count('outbox')).toBe(0);
  });

  it('requires a valid access token', async () => {
    expect((await post(undefined, body(), 'k-x')).status).toBe(401);
    expect((await post('garbage', body(), 'k-x')).status).toBe(401);
    expect(
      (await api(t.baseUrl, 'GET', `/transfers/${randomUUID()}`)).status,
    ).toBe(401);
    expect(await count('transfers')).toBe(0);
  });

  describe('GET /transfers/:id', () => {
    it('returns the owner their transfer, with derived status and steps', async () => {
      const created = await post(alice, body({ amount: '7.25' }), 'k-get');
      await t.sql.query(
        `INSERT INTO transfer_steps (transfer_id, step, attempt, outcome, started_at, finished_at)
         VALUES ($1, 'risk', 1, 'ok', now() - interval '2 seconds', now() - interval '1 second')`,
        [created.body.id],
      );
      const res = await api(
        t.baseUrl,
        'GET',
        `/transfers/${created.body.id}`,
        alice,
      );
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: created.body.id,
        amount: '7.25',
        status: 'processing',
      });
      expect(res.body.steps).toHaveLength(1);
      expect(res.body.steps[0]).toMatchObject({ step: 'risk', outcome: 'ok' });
      expect(res.body.steps[0].durationMs).toBeGreaterThanOrEqual(900);
    });

    it('shows retry_pending and failure details from the stored state', async () => {
      const created = await post(alice, body(), 'k-derived');
      await t.sql.query(
        `UPDATE transfers SET attempts = 2, next_attempt_at = now() + interval '1 minute' WHERE id = $1`,
        [created.body.id],
      );
      expect(
        (await api(t.baseUrl, 'GET', `/transfers/${created.body.id}`, alice))
          .body.status,
      ).toBe('retry_pending');
      await t.sql.query(
        `UPDATE transfers SET state = 'FAILED', failure_reason = 'insufficient_funds' WHERE id = $1`,
        [created.body.id],
      );
      const failed = await api(
        t.baseUrl,
        'GET',
        `/transfers/${created.body.id}`,
        alice,
      );
      expect(failed.body).toMatchObject({
        status: 'failed',
        failureReason: 'insufficient_funds',
      });
    });

    it("someone else's transfer and a missing one are the same 404", async () => {
      const created = await post(alice, body(), 'k-idor');
      const foreign = await api(
        t.baseUrl,
        'GET',
        `/transfers/${created.body.id}`,
        mallory,
      );
      const missing = await api(
        t.baseUrl,
        'GET',
        `/transfers/${randomUUID()}`,
        mallory,
      );
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(foreign.body).toEqual({ ...missing.body });
    });

    it('a non-UUID id is 400', async () => {
      expect(
        (await api(t.baseUrl, 'GET', '/transfers/not-a-uuid', alice)).status,
      ).toBe(400);
    });
  });

  describe('schema guards', () => {
    it('the database refuses what the API never sends', async () => {
      const insert = (over: string) =>
        t.sql.query(
          `INSERT INTO transfers (id, owner_id, idempotency_key, request_hash, correlation_id,
             from_wallet_id, to_identifier, amount_minor, currency, to_currency, deadline_at ${over.split('|')[0]})
           VALUES ($1, $2, 'k', 'h', $1, $1, 'a@b.c', ${over.split('|')[1] ?? '100'}, 'USD', 'USD', now() ${over.split('|')[2] ?? ''})`,
          [randomUUID(), ALICE],
        );
      await expect(insert('|0')).rejects.toThrow(
        /ck_transfers_amount_positive/,
      );
      await expect(insert('|-5')).rejects.toThrow(
        /ck_transfers_amount_positive/,
      );
      await expect(insert(", state|100|, 'FAILED'")).rejects.toThrow(
        /ck_transfers_failed_has_reason/,
      );
      await expect(insert(", state|100|, 'DONE'")).rejects.toThrow(
        /ck_transfers_state/,
      );
    });
  });
});

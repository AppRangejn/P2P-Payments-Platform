import { DataSource } from 'typeorm';
import {
  api,
  createTestApp,
  createWallet,
  registerUser,
  TestApp,
} from './helpers';

/**
 * `Idempotency-Key` on money-moving endpoints (spec §4.2, §4.3: same key =>
 * same result, exactly one effect, including parallel duplicates).
 */
describe('Idempotency-Key on deposit/withdraw (integration)', () => {
  let t: TestApp;
  let ds: DataSource;
  let token: string;
  let walletId: string;

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.app.get(DataSource);
  });
  beforeEach(async () => {
    token = await registerUser(t.baseUrl);
    walletId = await createWallet(t.baseUrl, token, 100);
  });
  afterAll(async () => {
    await t?.app.close();
  });

  const post = (
    op: string,
    amount: string,
    key?: string,
    as = token,
    wallet = walletId,
  ) =>
    api(
      t.baseUrl,
      'POST',
      `/wallets/${wallet}/${op}`,
      as,
      { amount },
      key ? { 'Idempotency-Key': key } : {},
    );

  async function balance(): Promise<string> {
    return (await api(t.baseUrl, 'GET', `/wallets/${walletId}`, token)).body
      .balance;
  }

  async function moneyEvents(type: string): Promise<number> {
    const [{ n }] = await ds.query(
      `SELECT count(*)::int AS n FROM events WHERE stream_id = $1 AND type = $2`,
      [walletId, type],
    );
    return n;
  }

  it('replays the stored response for a retried request and moves money once', async () => {
    const first = await post('withdraw', '30.00', 'retry-1');
    const second = await post('withdraw', '30.00', 'retry-1');

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect(await balance()).toBe('70.00');
    expect(await moneyEvents('MoneyWithdrawn')).toBe(1);
  });

  it('executes exactly once when 10 duplicates arrive in parallel', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => post('withdraw', '25.00', 'parallel-1')),
    );

    expect(results.map((r) => r.status)).toEqual(Array(10).fill(201));
    // Everyone sees the same outcome; only one of them actually executed.
    expect(new Set(results.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(
      results.filter((r) => !r.headers.get('idempotent-replayed')),
    ).toHaveLength(1);
    expect(await balance()).toBe('75.00');
    expect(await moneyEvents('MoneyWithdrawn')).toBe(1);
  });

  it.each([
    ['another amount', 'withdraw', '31.00'],
    ['another operation', 'deposit', '30.00'],
  ])(
    'rejects the same key with a different request (%s) with 422',
    async (_n, op, amount) => {
      expect((await post('withdraw', '30.00', 'reuse-1')).status).toBe(201);
      const res = await post(op, amount, 'reuse-1');
      expect(res.status).toBe(422);
      expect(await balance()).toBe('70.00');
    },
  );

  it('scopes keys per user: the same key from another user is independent', async () => {
    const otherToken = await registerUser(t.baseUrl);
    const otherWallet = await createWallet(t.baseUrl, otherToken, 100);
    expect((await post('withdraw', '10.00', 'shared-key')).status).toBe(201);
    const other = await post(
      'withdraw',
      '10.00',
      'shared-key',
      otherToken,
      otherWallet,
    );
    expect(other.status).toBe(201);
    expect(other.headers.get('idempotent-replayed')).toBeNull();
    expect(other.body.id).toBe(otherWallet);
  });

  it('replays a business rejection too: same key, same result even after the balance changed', async () => {
    const first = await post('withdraw', '150.00', 'after-topup');
    expect(first.status).toBe(400);
    expect(first.body.error).toBe('INSUFFICIENT_FUNDS');

    expect((await post('deposit', '100.00')).status).toBe(201);
    const retry = await post('withdraw', '150.00', 'after-topup');
    expect(retry.status).toBe(400);
    expect(retry.body).toEqual(first.body);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(await balance()).toBe('200.00');

    // A new attempt is a new intent with a new key.
    expect((await post('withdraw', '150.00', 'after-topup-2')).status).toBe(
      201,
    );
    expect(await balance()).toBe('50.00');
  });

  it.each(['has spaces', 'x'.repeat(129), 'semi;colon'])(
    'rejects a malformed key %j with 400',
    async (key) => {
      expect((await post('withdraw', '1.00', key)).status).toBe(400);
      expect(await balance()).toBe('100.00');
    },
  );
});

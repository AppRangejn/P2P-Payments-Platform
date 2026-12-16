import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import {
  api,
  createTestApp,
  createWallet,
  registerUser,
  TestApp,
} from './helpers';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Public wallet contract after the event-sourcing refactor: amounts are
 * decimal strings, one wallet per currency even under concurrent creation,
 * strict input validation.
 */
describe('Wallet API contract (integration)', () => {
  let t: TestApp;
  let ds: DataSource;

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.app.get(DataSource);
  });
  afterAll(async () => {
    await t?.app.close();
  });

  it('creates exactly one wallet per currency even for 20 parallel requests', async () => {
    const token = await registerUser(t.baseUrl);
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        api(t.baseUrl, 'POST', '/wallets', token, { currency: 'EUR' }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(20).fill(201));
    const ids = new Set(results.map((r) => r.body.id));
    expect(ids.size).toBe(1);

    const [{ accounts, opened }] = await ds.query(
      `SELECT (SELECT count(*)::int FROM account_balances WHERE account_id = $1) AS accounts,
              (SELECT count(*)::int FROM events WHERE stream_id = $1 AND type = 'AccountOpened') AS opened`,
      [[...ids][0]],
    );
    expect(accounts).toBe(1);
    expect(opened).toBe(1);
  });

  it('returns balances as decimal strings, with available and held', async () => {
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token, 12);
    const res = await api(
      t.baseUrl,
      'POST',
      `/wallets/${walletId}/withdraw`,
      token,
      {
        amount: '0.35',
      },
    );
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: walletId,
      ownerId: expect.any(String),
      currency: 'USD',
      balance: '11.65',
      available: '11.65',
      held: '0.00',
    });
    const list = await api(t.baseUrl, 'GET', '/wallets', token);
    expect(list.body).toEqual([res.body]);
  });

  it.each([
    ['a JSON number (floating point)', { amount: 20 }],
    ['more decimals than the currency', { amount: '1.001' }],
    ['a negative amount', { amount: '-1.00' }],
    ['zero', { amount: '0.00' }],
    ['exponent notation', { amount: '1e3' }],
    ['above the per-operation limit', { amount: '1000000000.01' }],
    ['an unknown extra field', { amount: '1.00', ownerId: 'someone-else' }],
    ['no amount', {}],
  ])('rejects %s with 400 and moves no money', async (_name, body) => {
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token, 5);
    const res = await api(
      t.baseUrl,
      'POST',
      `/wallets/${walletId}/deposit`,
      token,
      body,
    );
    expect(res.status).toBe(400);
    const after = await api(t.baseUrl, 'GET', `/wallets/${walletId}`, token);
    expect(after.body.balance).toBe('5.00');
  });

  it('stores the correlation id in the metadata of every event of the command', async () => {
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token);
    const correlationId = randomUUID();
    const res = await api(
      t.baseUrl,
      'POST',
      `/wallets/${walletId}/deposit`,
      token,
      { amount: '3.00' },
      { 'X-Correlation-Id': correlationId },
    );
    expect(res.status).toBe(201);
    expect(res.headers.get('x-correlation-id')).toBe(correlationId);
    const rows = await correlationsOfLastDeposit(walletId);
    expect(rows).toHaveLength(2); // wallet credit + external debit
    expect(rows.every((r) => r.correlation === correlationId)).toBe(true);
  });

  // Reviewer rule: the header is diagnostic, so a non-UUID value is replaced
  // by a generated UUID (never stored, never a 400 that blocks the payment).
  it.each(['flow-42', '<script>', 'a'.repeat(500), ''])(
    'replaces a non-UUID correlation id %p with a generated UUID',
    async (value) => {
      const token = await registerUser(t.baseUrl);
      const walletId = await createWallet(t.baseUrl, token);
      const res = await api(
        t.baseUrl,
        'POST',
        `/wallets/${walletId}/deposit`,
        token,
        { amount: '3.00' },
        { 'X-Correlation-Id': value },
      );
      expect(res.status).toBe(201);
      const echoed = res.headers.get('x-correlation-id');
      expect(echoed).toMatch(UUID);
      expect(echoed).not.toBe(value);
      const rows = await correlationsOfLastDeposit(walletId);
      expect(rows.map((r) => r.correlation)).toEqual([echoed, echoed]);
    },
  );

  async function correlationsOfLastDeposit(
    walletId: string,
  ): Promise<Array<{ type: string; correlation: string }>> {
    return ds.query(
      `SELECT type, metadata->>'correlationId' AS correlation FROM events
       WHERE payload->>'entryId' = (
         SELECT payload->>'entryId' FROM events
         WHERE stream_id = $1 AND type = 'MoneyDeposited'
         ORDER BY stream_version DESC LIMIT 1)`,
      [walletId],
    );
  }

  it('rejects an unsupported currency', async () => {
    const token = await registerUser(t.baseUrl);
    const res = await api(t.baseUrl, 'POST', '/wallets', token, {
      currency: 'GBP',
    });
    expect(res.status).toBe(400);
  });

  it('never exposes SQL or internals on bad input', async () => {
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token);
    const res = await api(
      t.baseUrl,
      'POST',
      `/wallets/${walletId}/withdraw`,
      token,
      {
        amount: '99999999.00',
      },
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INSUFFICIENT_FUNDS');
    expect(JSON.stringify(res.body)).not.toMatch(
      /select|insert|account_balances|stack/i,
    );
  });
});

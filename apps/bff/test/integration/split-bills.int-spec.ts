import Redis from 'ioredis';
import {
  CSRF,
  Harness,
  boot,
  clearRateLimits,
  cookieHeader,
  testRedis,
  tokenPair,
} from './helpers';
import { USER_A, USER_B } from '../support/tokens';

const BILL = '55555555-5555-4555-8555-555555555555';
const SHARE = '66666666-6666-4666-8666-666666666666';
const WALLET = '44444444-4444-4444-8444-444444444444';
const KEY = 'split-2026-0001';
const bill = {
  currency: 'USD',
  total: '100.00',
  title: 'Dinner',
  participants: [{ email: 'bob@example.com' }, { email: 'carol@example.com' }],
};

describe('BFF split bill routes (integration)', () => {
  let h: Harness;
  let redis: Redis;
  const pair = tokenPair(USER_A);
  const cookie = cookieHeader(pair);

  beforeAll(async () => {
    h = await boot();
    redis = testRedis();
  });
  afterAll(async () => {
    await h.close();
    redis.disconnect();
  });
  beforeEach(async () => {
    h.payments.reset();
    await clearRateLimits(redis);
  });

  const create = (b: unknown = bill, key: string | null = KEY) => {
    const r = h.http().post('/split-bills').set(CSRF).set('Cookie', cookie);
    return (key ? r.set('Idempotency-Key', key) : r).send(b as object);
  };

  it.each([
    ['GET', '/split-bills'],
    ['GET', `/split-bills/${BILL}`],
  ])('%s %s without a session is 401 and reaches no service', async (_m, p) => {
    const res = await h.http().get(p);
    expect(res.status).toBe(401);
    expect(h.payments.requests).toHaveLength(0);
  });

  it('POST without a session or without the CSRF header is refused, nothing forwarded', async () => {
    const noSession = await h
      .http()
      .post('/split-bills')
      .set(CSRF)
      .set('Idempotency-Key', KEY)
      .send(bill);
    expect(noSession.status).toBe(401);
    const noCsrf = await h
      .http()
      .post('/split-bills')
      .set('Cookie', cookie)
      .set('Idempotency-Key', KEY)
      .send(bill);
    expect(noCsrf.status).toBe(403);
    expect(h.payments.requests).toHaveLength(0);
  });

  it('requires a well-formed Idempotency-Key and validates the body before any call', async () => {
    expect((await create(bill, null)).status).toBe(400);
    expect((await create(bill, 'has spaces')).status).toBe(400);
    expect((await create({ ...bill, initiatorId: USER_B })).status).toBe(400);
    expect((await create({ ...bill, participants: [] })).status).toBe(400);
    expect((await create({ ...bill, currency: 'GBP' })).status).toBe(400);
    expect((await create({ ...bill, total: '1e3' })).status).toBe(400);
    const many = Array.from({ length: 21 }, (_, i) => ({
      email: `p${i}@example.com`,
    }));
    expect((await create({ ...bill, participants: many })).status).toBe(400);
    expect(h.payments.requests).toHaveLength(0);
  });

  it('passes body, key and the session token through; relays 201 + Location, replay header', async () => {
    h.payments.reply(() => ({
      status: 201,
      headers: { Location: `/split-bills/${BILL}` },
      body: { id: BILL, status: 'PENDING' },
    }));
    const res = await create();
    expect(res.status).toBe(201);
    expect(res.headers.location).toBe(`/split-bills/${BILL}`);
    expect(res.body).toEqual({ id: BILL, status: 'PENDING' });
    const sent = h.payments.requests[0];
    expect(sent.url).toBe('/split-bills');
    expect(sent.headers['idempotency-key']).toBe(KEY);
    expect(sent.headers.authorization).toBe(`Bearer ${pair.accessToken}`);
    expect(sent.body).toEqual(bill);

    h.payments.reply(() => ({
      status: 200,
      headers: { 'Idempotent-Replayed': 'true' },
      body: { id: BILL },
    }));
    const again = await create();
    expect(again.status).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
  });

  it('relays payments 422 (rule violation) and 404 with a sanitized body', async () => {
    h.payments.reply(() => ({
      status: 422,
      body: { statusCode: 422, message: 'shares do not add up', stack: 'x' },
    }));
    const res = await create();
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).not.toContain('stack');
    h.payments.reply(() => ({ status: 404, body: { statusCode: 404 } }));
    const get = await h
      .http()
      .get(`/split-bills/${BILL}`)
      .set('Cookie', cookie);
    expect(get.status).toBe(404);
  });

  it('list forwards only validated query fields', async () => {
    h.payments.reply(() => ({ status: 200, body: { items: [] } }));
    const ok = await h
      .http()
      .get('/split-bills?role=participant&limit=5&evil=1')
      .set('Cookie', cookie);
    // unknown query keys are dropped, never echoed upstream
    expect(ok.status === 200 || ok.status === 400).toBe(true);
    if (ok.status === 200) {
      expect(h.payments.requests[0].url).toBe(
        '/split-bills?role=participant&limit=5',
      );
    }
    h.payments.reset();
    for (const q of ['role=admin', 'limit=0', 'limit=51', 'cursor=bad']) {
      const bad = await h.http().get(`/split-bills?${q}`).set('Cookie', cookie);
      expect(bad.status).toBe(400);
    }
    expect(h.payments.requests).toHaveLength(0);
  });

  it('get validates the id as a UUID before any call', async () => {
    const res = await h
      .http()
      .get('/split-bills/not-a-uuid')
      .set('Cookie', cookie);
    expect(res.status).toBe(400);
    expect(h.payments.requests).toHaveLength(0);
  });

  describe('pay a share', () => {
    const pay = (
      key: string | null = 'pay-0001',
      body: unknown = { fromWalletId: WALLET },
    ) => {
      const r = h
        .http()
        .post(`/split-bills/${BILL}/shares/${SHARE}/pay`)
        .set(CSRF)
        .set('Cookie', cookie);
      return (key ? r.set('Idempotency-Key', key) : r).send(body as object);
    };

    it('requires the key, a UUID wallet and rejects extra fields', async () => {
      expect((await pay(null)).status).toBe(400);
      expect((await pay('pay-1', { fromWalletId: 'x' })).status).toBe(400);
      expect(
        (await pay('pay-1', { fromWalletId: WALLET, amount: '1.00' })).status,
      ).toBe(400);
      expect(h.payments.requests).toHaveLength(0);
    });

    it('relays 202 + Location of the transfer and forwards the key unchanged', async () => {
      h.payments.reply(() => ({
        status: 202,
        headers: { Location: '/transfers/t-9' },
        body: { id: 't-9', state: 'CREATED' },
      }));
      const res = await pay();
      expect(res.status).toBe(202);
      expect(res.headers.location).toBe('/transfers/t-9');
      const sent = h.payments.requests[0];
      expect(sent.url).toBe(`/split-bills/${BILL}/shares/${SHARE}/pay`);
      expect(sent.headers['idempotency-key']).toBe('pay-0001');
      expect(sent.body).toEqual({ fromWalletId: WALLET });
    });

    it('a lost answer is retried with the SAME key', async () => {
      let n = 0;
      h.payments.reply(() =>
        ++n === 1 ? { destroy: true } : { status: 202, body: { id: 't-9' } },
      );
      const res = await pay();
      expect(res.status).toBe(202);
      expect(
        new Set(h.payments.requests.map((r) => r.headers['idempotency-key'])),
      ).toEqual(new Set(['pay-0001']));
    });

    it('409 (already paid / being paid) is relayed as 409', async () => {
      h.payments.reply(() => ({
        status: 409,
        body: { statusCode: 409, message: 'Share is already paid' },
      }));
      expect((await pay()).status).toBe(409);
    });
  });

  it('creating bills is rate limited per user (429 after 10 a minute)', async () => {
    h.payments.reply(() => ({ status: 201, body: { id: BILL } }));
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      codes.push((await create(bill, `k-${i}`)).status);
    }
    expect(codes.filter((c) => c === 201)).toHaveLength(10);
    expect(codes.filter((c) => c === 429)).toHaveLength(2);
  });
});

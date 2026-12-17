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

const WALLET = '44444444-4444-4444-8444-444444444444';
const KEY = 'transfer-2026-0001';
const transferBody = {
  fromWalletId: WALLET,
  toWalletIdentifier: 'bob@example.com',
  amount: '12.50',
  currency: 'USD',
};

describe('BFF proxy routes (integration)', () => {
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
    h.ledger.reset();
    h.payments.reset();
    h.notifications.reset();
    await clearRateLimits(redis);
  });

  describe('authentication', () => {
    it.each([
      ['GET', '/wallets'],
      ['GET', `/wallets/${WALLET}`],
      ['GET', '/transfers/' + WALLET],
      ['GET', '/activity'],
      ['GET', '/overview'],
    ])(
      '%s %s without a session is 401 and reaches no service',
      async (_m, path) => {
        const res = await h.http().get(path);
        expect(res.status).toBe(401);
        expect(
          [h.ledger, h.payments, h.notifications].flatMap((u) => u.requests),
        ).toHaveLength(0);
      },
    );

    it('POST /transfers without a session is 401 (and nothing is forwarded)', async () => {
      const res = await h
        .http()
        .post('/transfers')
        .set(CSRF)
        .set('Idempotency-Key', KEY)
        .send(transferBody);
      expect(res.status).toBe(401);
      expect(h.payments.requests).toHaveLength(0);
    });
  });

  describe('identity forwarding (IDOR by construction)', () => {
    it('forwards only the session token; a client-sent user id or Authorization header is ignored', async () => {
      h.ledger.reply(() => ({ status: 200, body: [] }));
      const other = tokenPair(USER_B);
      await h
        .http()
        .get(`/wallets?userId=${USER_B}`)
        .set('Cookie', cookie)
        .set('Authorization', `Bearer ${other.accessToken}`)
        .set('X-User-Id', USER_B);
      const sent = h.ledger.requests[0];
      expect(sent.url).toBe('/wallets');
      expect(sent.headers.authorization).toBe(`Bearer ${pair.accessToken}`);
      expect(sent.headers['x-user-id']).toBeUndefined();
    });

    it('a body field that names another owner is rejected (400), not forwarded', async () => {
      const res = await h
        .http()
        .post('/transfers')
        .set(CSRF)
        .set('Cookie', cookie)
        .set('Idempotency-Key', KEY)
        .send({ ...transferBody, ownerId: USER_B });
      expect(res.status).toBe(400);
      expect(h.payments.requests).toHaveLength(0);
    });

    it("ledger's 404 for someone else's wallet is relayed as 404", async () => {
      h.ledger.reply(() => ({
        status: 404,
        body: { statusCode: 404, message: 'Wallet not found' },
      }));
      const res = await h
        .http()
        .get(`/wallets/${WALLET}`)
        .set('Cookie', cookie);
      expect(res.status).toBe(404);
    });

    it('a non-UUID wallet id is 400 before any call', async () => {
      const res = await h
        .http()
        .get('/wallets/not-a-uuid')
        .set('Cookie', cookie);
      expect(res.status).toBe(400);
      expect(h.ledger.requests).toHaveLength(0);
    });
  });

  describe('transfers and idempotency', () => {
    it('requires the Idempotency-Key (400) and validates its format', async () => {
      const missing = await h
        .http()
        .post('/transfers')
        .set(CSRF)
        .set('Cookie', cookie)
        .send(transferBody);
      expect(missing.status).toBe(400);
      const bad = await h
        .http()
        .post('/transfers')
        .set(CSRF)
        .set('Cookie', cookie)
        .set('Idempotency-Key', 'has spaces')
        .send(transferBody);
      expect(bad.status).toBe(400);
      expect(h.payments.requests).toHaveLength(0);
    });

    it('passes key, body and token through unchanged and relays 202 + Location', async () => {
      h.payments.reply(() => ({
        status: 202,
        headers: { Location: '/transfers/t-1' },
        body: { id: 't-1', status: 'CREATED' },
      }));
      const res = await h
        .http()
        .post('/transfers')
        .set(CSRF)
        .set('Cookie', cookie)
        .set('Idempotency-Key', KEY)
        .send(transferBody);
      expect(res.status).toBe(202);
      expect(res.headers.location).toBe('/transfers/t-1');
      expect(res.body).toEqual({ id: 't-1', status: 'CREATED' });
      const sent = h.payments.requests[0];
      expect(sent.headers['idempotency-key']).toBe(KEY);
      expect(sent.headers.authorization).toBe(`Bearer ${pair.accessToken}`);
      expect(sent.body).toEqual(transferBody);
    });

    it('a replay returns the same answer and exposes Idempotent-Replayed', async () => {
      h.payments.reply(() => ({
        status: 202,
        headers: { 'Idempotent-Replayed': 'true' },
        body: { id: 't-1' },
      }));
      const res = await h
        .http()
        .post('/transfers')
        .set(CSRF)
        .set('Cookie', cookie)
        .set('Idempotency-Key', KEY)
        .send(transferBody);
      expect(res.headers['idempotent-replayed']).toBe('true');
    });

    it('a lost answer is retried with the SAME key (safe), one logical transfer', async () => {
      let n = 0;
      h.payments.reply(() =>
        ++n === 1 ? { destroy: true } : { status: 202, body: { id: 't-1' } },
      );
      const res = await h
        .http()
        .post('/transfers')
        .set(CSRF)
        .set('Cookie', cookie)
        .set('Idempotency-Key', KEY)
        .send(transferBody);
      expect(res.status).toBe(202);
      expect(h.payments.requests).toHaveLength(2);
      expect(
        new Set(h.payments.requests.map((r) => r.headers['idempotency-key'])),
      ).toEqual(new Set([KEY]));
    });

    it('422 (same key, other body) is relayed as 422', async () => {
      h.payments.reply(() => ({
        status: 422,
        body: { statusCode: 422, message: 'Idempotency-Key reused' },
      }));
      const res = await h
        .http()
        .post('/transfers')
        .set(CSRF)
        .set('Cookie', cookie)
        .set('Idempotency-Key', KEY)
        .send(transferBody);
      expect(res.status).toBe(422);
    });

    it('rejects JSON-number amounts and unsupported currencies at the edge', async () => {
      for (const body of [
        { ...transferBody, amount: 12.5 },
        { ...transferBody, amount: '1e3' },
        { ...transferBody, currency: 'BTC' },
        { ...transferBody, toWalletIdentifier: 'not-an-email' },
      ]) {
        const res = await h
          .http()
          .post('/transfers')
          .set(CSRF)
          .set('Cookie', cookie)
          .set('Idempotency-Key', KEY)
          .send(body);
        expect(res.status).toBe(400);
      }
      expect(h.payments.requests).toHaveLength(0);
    });

    it('creating transfers is limited per user (21st in a minute is 429)', async () => {
      h.payments.reply(() => ({ status: 202, body: { id: 't' } }));
      let status = 0;
      for (let i = 0; i < 21; i++) {
        status = (
          await h
            .http()
            .post('/transfers')
            .set(CSRF)
            .set('Cookie', cookie)
            .set('Idempotency-Key', `k-${i}`)
            .send(transferBody)
        ).status;
      }
      expect(status).toBe(429);
      expect(h.payments.requests).toHaveLength(20);
    });

    it('GET /transfers/:id relays the status', async () => {
      h.payments.reply(() => ({
        status: 200,
        body: { id: 't-1', status: 'COMPLETED' },
      }));
      const res = await h
        .http()
        .get(`/transfers/${WALLET}`)
        .set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('COMPLETED');
      expect(h.payments.requests[0].url).toBe(`/transfers/${WALLET}`);
    });
  });

  describe('wallets and money calls', () => {
    it('deposit/withdraw without an Idempotency-Key is 400 and never reaches ledger', async () => {
      for (const op of ['deposit', 'withdraw']) {
        const res = await h
          .http()
          .post(`/wallets/${WALLET}/${op}`)
          .set(CSRF)
          .set('Cookie', cookie)
          .send({ amount: '10.00' });
        expect(res.status).toBe(400);
      }
      expect(h.ledger.requests).toHaveLength(0);
    });

    it('a keyed money call whose answer is lost says the outcome is unknown (retry with the same key)', async () => {
      h.ledger.reply(() => ({ destroy: true }));
      const res = await h
        .http()
        .post(`/wallets/${WALLET}/deposit`)
        .set(CSRF)
        .set('Cookie', cookie)
        .set('Idempotency-Key', 'dep-x')
        .send({ amount: '10.00' });
      expect(res.status).toBe(502);
      expect(res.body.message).toMatch(
        /outcome is unknown.*same Idempotency-Key/,
      );
      expect(
        h.ledger.requests.every(
          (r) => r.headers['idempotency-key'] === 'dep-x',
        ),
      ).toBe(true);
    });

    it('deposit with a key passes it through and may be retried', async () => {
      let n = 0;
      h.ledger.reply(() =>
        ++n === 1
          ? { destroy: true }
          : { status: 201, body: { balance: '10.00' } },
      );
      const res = await h
        .http()
        .post(`/wallets/${WALLET}/deposit`)
        .set(CSRF)
        .set('Cookie', cookie)
        .set('Idempotency-Key', 'dep-1')
        .send({ amount: '10.00' });
      expect(res.status).toBe(201);
      expect(
        h.ledger.requests.map((r) => r.headers['idempotency-key']),
      ).toEqual(['dep-1', 'dep-1']);
    });

    it('domain errors keep their status and a sanitized body', async () => {
      h.ledger.reply(() => ({
        status: 409,
        body: {
          statusCode: 409,
          message: 'Insufficient funds',
          query: 'SELECT secret',
        },
      }));
      const res = await h
        .http()
        .post(`/wallets/${WALLET}/withdraw`)
        .set(CSRF)
        .set('Cookie', cookie)
        .set('Idempotency-Key', 'wd-1')
        .send({ amount: '999.00' });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        statusCode: 409,
        message: 'Insufficient funds',
      });
    });

    it('a 500 from ledger never leaks its body', async () => {
      h.ledger.reply(() => ({
        status: 500,
        body: { stack: 'Error at /app/secret.ts', sql: 'SELECT 1' },
      }));
      const res = await h.http().get('/wallets').set('Cookie', cookie);
      expect(res.status).toBe(502);
      expect(JSON.stringify(res.body)).not.toMatch(/secret|SELECT|stack/);
    });

    it('a slow upstream is 504', async () => {
      h.ledger.reply(() => ({ status: 200, body: [], delayMs: 900 }));
      const res = await h.http().get('/wallets').set('Cookie', cookie);
      expect(res.status).toBe(504);
    });

    it('creating a wallet validates the currency', async () => {
      const res = await h
        .http()
        .post('/wallets')
        .set(CSRF)
        .set('Cookie', cookie)
        .send({ currency: 'XXX' });
      expect(res.status).toBe(400);
      expect(h.ledger.requests).toHaveLength(0);
    });
  });

  describe('activity', () => {
    it('forwards validated filters only and the session token', async () => {
      h.notifications.reply(() => ({ status: 200, body: { items: [] } }));
      const res = await h
        .http()
        .get('/activity?type=transfer.received&before=120&limit=20')
        .set('Cookie', cookie);
      expect(res.status).toBe(200);
      const sent = h.notifications.requests[0];
      expect(sent.url).toBe(
        '/activity?type=transfer.received&before=120&limit=20',
      );
      expect(sent.headers.authorization).toBe(`Bearer ${pair.accessToken}`);
    });

    it.each([
      '/activity?type=other',
      '/activity?before=abc',
      '/activity?limit=100000',
      '/activity?userId=' + USER_B,
    ])('%s is 400 and not forwarded', async (path) => {
      const res = await h.http().get(path).set('Cookie', cookie);
      expect(res.status).toBe(400);
      expect(h.notifications.requests).toHaveLength(0);
    });
  });

  describe('overview (partial answers)', () => {
    it('returns both sections when everything is up', async () => {
      h.ledger.reply(() => ({ status: 200, body: [{ id: WALLET }] }));
      h.notifications.reply(() => ({ status: 200, body: { items: [] } }));
      const res = await h.http().get('/overview').set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        wallets: [{ id: WALLET }],
        activity: { items: [] },
        degraded: [],
      });
    });

    it('a failing section is reported in `degraded`, the rest is still returned', async () => {
      h.ledger.reply(() => ({ status: 200, body: [{ id: WALLET }] }));
      h.notifications.reply(() => ({ status: 500, body: { stack: 'x' } }));
      const res = await h.http().get('/overview').set('Cookie', cookie);
      expect(res.status).toBe(200);
      expect(res.body.wallets).toEqual([{ id: WALLET }]);
      expect(res.body.activity).toBeNull();
      expect(res.body.degraded).toEqual(['activity']);
    });

    it('an upstream 401 stays 401 (never degraded)', async () => {
      h.ledger.reply(() => ({ status: 401, body: {} }));
      h.notifications.reply(() => ({ status: 200, body: { items: [] } }));
      const res = await h.http().get('/overview').set('Cookie', cookie);
      expect(res.status).toBe(401);
    });
  });

  describe('tracing and correlation', () => {
    it('forwards a valid X-Correlation-Id and drops a malicious one', async () => {
      h.ledger.reply(() => ({ status: 200, body: [] }));
      const id = '55555555-5555-4555-8555-555555555555';
      await h
        .http()
        .get('/wallets')
        .set('Cookie', cookie)
        .set('X-Correlation-Id', id);
      await h
        .http()
        .get('/wallets')
        .set('Cookie', cookie)
        .set('X-Correlation-Id', 'a\\nb<script>');
      expect(h.ledger.requests[0].headers['x-correlation-id']).toBe(id);
      expect(h.ledger.requests[1].headers['x-correlation-id']).toBeUndefined();
    });
  });

  describe('hygiene', () => {
    it('/health works and /metrics exposes BFF counters', async () => {
      expect((await h.http().get('/health')).body).toEqual({
        status: 'ok',
        service: 'bff',
      });
      h.ledger.reply(() => ({ status: 200, body: [] }));
      await h.http().get('/wallets').set('Cookie', cookie);
      const metrics = await h.http().get('/metrics');
      expect(metrics.text).toContain('bff_upstream_requests_total');
    });

    it('responses are not cacheable, carry nosniff and never echo the token', async () => {
      h.ledger.reply(() => ({ status: 200, body: [] }));
      const res = await h.http().get('/wallets').set('Cookie', cookie);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(JSON.stringify(res.headers)).not.toContain(pair.accessToken);
    });
  });
});

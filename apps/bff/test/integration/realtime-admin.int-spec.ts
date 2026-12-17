import { JwtService } from '@nestjs/jwt';
import Redis from 'ioredis';
import {
  CSRF,
  Harness,
  boot,
  clearRateLimits,
  cookieHeader,
  testRedis,
  ticketIssuer,
  tokenPair,
} from './helpers';
import { jaegerBody } from '../support/jaeger-fixture';
import { USER_A, USER_B } from '../support/tokens';

const WALLET = '44444444-4444-4444-8444-444444444444';
const jwt = new JwtService();
const ticketPem = ticketIssuer.publicKey
  .export({ type: 'spki', format: 'pem' })
  .toString();

describe('BFF realtime ticket and admin (integration)', () => {
  let h: Harness;
  let redis: Redis;
  const user = cookieHeader(tokenPair(USER_A, 'user'));
  const admin = cookieHeader(tokenPair(USER_B, 'admin'));

  beforeAll(async () => {
    h = await boot();
    redis = testRedis();
  });
  afterAll(async () => {
    await h.close();
    redis.disconnect();
  });
  beforeEach(async () => {
    for (const u of [h.ledger, h.payments, h.notifications, h.jaeger])
      u.reset();
    await clearRateLimits(redis);
  });

  describe('POST /realtime/ticket', () => {
    it('needs a session (401) and the CSRF header (403)', async () => {
      expect((await h.http().post('/realtime/ticket').set(CSRF)).status).toBe(
        401,
      );
      expect(
        (await h.http().post('/realtime/ticket').set('Cookie', user)).status,
      ).toBe(403);
    });

    it('issues a ticket the notifications service can verify with the BFF PUBLIC key only', async () => {
      const pair = tokenPair(USER_A);
      const res = await h
        .http()
        .post('/realtime/ticket')
        .set(CSRF)
        .set('Cookie', cookieHeader(pair));
      expect(res.status).toBe(200);
      expect(res.body.url).toBe('ws://localhost:3003/ws');
      const claims = jwt.verify(res.body.ticket, {
        publicKey: ticketPem,
        algorithms: ['ES256'],
        issuer: 'bff',
        audience: 'notifications-ws',
      });
      expect(claims.sub).toBe(USER_A);
      expect(claims.exp - claims.iat).toBe(30);
      expect(res.body.ticket).not.toContain(pair.accessToken);
      expect(JSON.stringify(claims)).not.toContain(pair.accessToken);
    });

    it('the ticket is bound to the session user: a client-sent user id changes nothing', async () => {
      const res = await h
        .http()
        .post('/realtime/ticket')
        .set(CSRF)
        .set('Cookie', user)
        .send({ userId: USER_B });
      expect(jwt.decode(res.body.ticket)?.sub).toBe(USER_A);
    });

    it('is limited per user (11th in a minute is 429) and every ticket is unique', async () => {
      const jtis = new Set<string>();
      let last = 0;
      for (let i = 0; i < 11; i++) {
        const res = await h
          .http()
          .post('/realtime/ticket')
          .set(CSRF)
          .set('Cookie', user);
        last = res.status;
        if (res.status === 200) jtis.add(jwt.decode(res.body.ticket)?.jti);
      }
      expect(last).toBe(429);
      expect(jtis.size).toBe(10);
    });
  });

  describe('admin routes', () => {
    const paths = [
      `/admin/wallets/${WALLET}/events`,
      '/admin/reconciliation',
      '/admin/traces',
      '/admin/saga-timings',
    ];

    it.each(paths)(
      'GET %s: no session is 401, a normal user is 403, nothing is forwarded',
      async (path) => {
        expect((await h.http().get(path)).status).toBe(401);
        expect((await h.http().get(path).set('Cookie', user)).status).toBe(403);
        expect([h.ledger, h.jaeger].flatMap((u) => u.requests)).toHaveLength(0);
      },
    );

    it('event log: forwards to ledger with the caller token and validated query only', async () => {
      h.ledger.reply(() => ({ status: 200, body: { events: [] } }));
      const pair = tokenPair(USER_B, 'admin');
      const res = await h
        .http()
        .get(`/admin/wallets/${WALLET}/events?after=3&limit=50`)
        .set('Cookie', cookieHeader(pair));
      expect(res.status).toBe(200);
      const sent = h.ledger.requests[0];
      expect(sent.url).toBe(
        `/admin/v1/wallets/${WALLET}/events?after=3&limit=50`,
      );
      expect(sent.headers.authorization).toBe(`Bearer ${pair.accessToken}`);
    });

    it.each([
      '/admin/wallets/not-a-uuid/events',
      `/admin/wallets/${WALLET}/events?limit=500`,
      `/admin/wallets/${WALLET}/events?after=-1`,
      `/admin/wallets/${WALLET}/events?x=1`,
      '/admin/reconciliation?from=yesterday',
      '/admin/reconciliation?to=2026-13-45',
    ])('GET %s is 400 before any call', async (path) => {
      const res = await h.http().get(path).set('Cookie', admin);
      expect(res.status).toBe(400);
      expect(h.ledger.requests).toHaveLength(0);
    });

    it('reconciliation relays the report (money stays strings) and ledger 403 stays 403', async () => {
      h.ledger.reply(() => ({
        status: 200,
        body: { consistent: true, totals: { USD: '0.00' } },
      }));
      const res = await h
        .http()
        .get(
          '/admin/reconciliation?from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z',
        )
        .set('Cookie', admin);
      expect(res.body).toEqual({ consistent: true, totals: { USD: '0.00' } });
      expect(h.ledger.requests[0].url).toBe(
        '/admin/v1/reconciliation?from=2026-01-01T00%3A00%3A00Z&to=2026-02-01T00%3A00%3A00Z',
      );
      h.ledger.reply(() => ({ status: 403, body: { message: 'Forbidden' } }));
      expect(
        (await h.http().get('/admin/reconciliation').set('Cookie', admin))
          .status,
      ).toBe(403);
    });

    it('traces: summaries only, no tags, urls or process data', async () => {
      h.jaeger.reply(() => ({ status: 200, body: jaegerBody() }));
      const res = await h
        .http()
        .get('/admin/traces?service=bff&lookback=6h&limit=5')
        .set('Cookie', admin);
      expect(res.status).toBe(200);
      expect(res.body.traces).toHaveLength(1);
      expect(res.body.traces[0]).toMatchObject({
        traceId: 'abc123',
        rootService: 'bff',
        spanCount: 3,
      });
      const json = JSON.stringify(res.body);
      for (const secret of [
        'secret=1',
        'user-123',
        'internal-host',
        'tags',
        'processes',
      ]) {
        expect(json).not.toContain(secret);
      }
      expect(h.jaeger.requests[0].url).toBe(
        '/api/traces?service=bff&lookback=6h&limit=5',
      );
    });

    it.each([
      '/admin/traces?service=evil',
      '/admin/traces?service=bff%26limit%3D9999',
      '/admin/traces?lookback=30d',
      '/admin/traces?limit=21',
      '/admin/saga-timings?limit=101',
      '/admin/saga-timings?service=bff',
    ])('GET %s is 400 and never reaches Jaeger', async (path) => {
      expect((await h.http().get(path).set('Cookie', admin)).status).toBe(400);
      expect(h.jaeger.requests).toHaveLength(0);
    });

    it('saga timings: one Jaeger query per saga operation, traces merged, steps computed', async () => {
      h.jaeger.reply(() => ({
        status: 200,
        body: jaegerBody({ sagaMs: [10, 30] }),
      }));
      const res = await h
        .http()
        .get('/admin/saga-timings?limit=20')
        .set('Cookie', admin);
      expect(res.status).toBe(200);
      // the same trace came back for every operation but is counted once
      expect(res.body.sampledTraces).toBe(1);
      expect(res.body.steps.map((s: { step: string }) => s.step)).toEqual([
        'CAPTURING',
        'HOLDING',
      ]);
      expect(res.body.steps[0]).toMatchObject({ count: 1, avgMs: 30 });
      const urls = h.jaeger.requests.map((r) => r.url);
      expect(urls).toHaveLength(7);
      expect(urls).toContain(
        '/api/traces?service=payments-service&lookback=1h&limit=20&operation=saga.HOLDING',
      );
    });

    it('Jaeger failing is 502 and its body never leaks', async () => {
      h.jaeger.reply(() => ({
        status: 500,
        body: { errors: [{ msg: 'internal secret path /var/x' }] },
      }));
      const res = await h.http().get('/admin/traces').set('Cookie', admin);
      expect(res.status).toBe(502);
      expect(JSON.stringify(res.body)).not.toContain('secret');
    });

    it('a 4xx from Jaeger is a 502, not an empty list', async () => {
      h.jaeger.reply(() => ({
        status: 400,
        body: { errors: [{ msg: 'bad' }] },
      }));
      expect(
        (await h.http().get('/admin/traces').set('Cookie', admin)).status,
      ).toBe(502);
    });

    it('is rate limited per admin (31st request in a minute is 429)', async () => {
      h.jaeger.reply(() => ({ status: 200, body: jaegerBody() }));
      let last = 0;
      for (let i = 0; i < 31; i++) {
        last = (await h.http().get('/admin/traces').set('Cookie', admin))
          .status;
      }
      expect(last).toBe(429);
    });
  });

  describe('feed rate limit (regression: class-level policy)', () => {
    it('GET /activity is limited per user (121st in a minute is 429)', async () => {
      h.notifications.reply(() => ({ status: 200, body: { items: [] } }));
      let last = 0;
      for (let i = 0; i < 121; i++) {
        last = (await h.http().get('/activity').set('Cookie', user)).status;
      }
      expect(last).toBe(429);
      expect(h.notifications.requests).toHaveLength(120);
    });
  });
});

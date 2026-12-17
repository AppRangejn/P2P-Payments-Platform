import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { api, createTestApp, registerUser, TestApp } from './helpers';

/**
 * Rate limits end to end: real HTTP stack, real Postgres and the compose
 * Redis (127.0.0.1:6379). Only this spec turns the limits on.
 */
describe('Rate limits (integration, Redis)', () => {
  let t: TestApp;
  let redis: Redis;

  beforeAll(async () => {
    t = await createTestApp({ rateLimit: true });
    redis = new Redis({
      host: process.env.REDIS_HOST,
      port: Number(process.env.REDIS_PORT),
      password: process.env.REDIS_PASSWORD || undefined,
    });
  });
  afterAll(async () => {
    await t?.app.close();
    redis?.disconnect();
  });
  // Counters of one test must not leak into the next (only our own keys).
  beforeEach(async () => {
    const keys = await redis.keys('rl:*');
    if (keys.length > 0) await redis.del(...keys);
  });

  const login = (email: string, headers: Record<string, string> = {}) =>
    api(
      t.baseUrl,
      'POST',
      '/auth/login',
      undefined,
      { email, password: 'wrong-password' },
      headers,
    );
  const fresh = () => `rl-${randomUUID()}@example.com`;

  it('login: blocks the 11th attempt for one email with 429 + Retry-After', async () => {
    const email = fresh();
    for (let i = 0; i < 10; i++) {
      expect((await login(email)).status).toBe(401);
    }
    const blocked = await login(email);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after-email'))).toBeGreaterThan(0);
  });

  it('login: the email limit ignores letter case and other emails are unaffected', async () => {
    const email = fresh();
    for (let i = 0; i < 10; i++)
      await login(i % 2 ? email.toUpperCase() : email);
    expect((await login(email.toUpperCase())).status).toBe(429);
    expect((await login(fresh())).status).toBe(401);
  });

  it('login: parallel attempts cannot overshoot the limit', async () => {
    const email = fresh();
    const results = await Promise.all(
      Array.from({ length: 30 }, () => login(email)),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 401)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(20);
  });

  it('login: a spoofed X-Forwarded-For does not open a new address bucket', async () => {
    // Express trust proxy is off: the forged header is ignored, so the same
    // email still hits its per-email limit (10 per 15 min) whatever the header.
    const email = fresh();
    for (let i = 0; i < 10; i++) {
      const res = await login(email, { 'X-Forwarded-For': `10.0.0.${i}` });
      expect(res.status).toBe(401);
    }
    const next = await login(email, { 'X-Forwarded-For': '203.0.113.9' });
    expect(next.status).toBe(429);
  });

  it('login/register/refresh: users behind one address (the BFF) are not throttled together', async () => {
    for (let i = 0; i < 35; i++)
      expect((await login(fresh())).status).toBe(401);
    for (let i = 0; i < 12; i++) {
      const res = await api(t.baseUrl, 'POST', '/auth/register', undefined, {
        email: fresh(),
        password: 'password123',
      });
      expect(res.status).toBe(201);
    }
    for (let i = 0; i < 65; i++) {
      const res = await api(t.baseUrl, 'POST', '/auth/refresh', undefined, {
        refreshToken: `session-${i}`,
      });
      expect(res.status).toBe(401);
    }
  });

  it('refresh: repeating one token is limited (10 per minute)', async () => {
    const refresh = () =>
      api(t.baseUrl, 'POST', '/auth/refresh', undefined, {
        refreshToken: 'not-a-token',
      });
    for (let i = 0; i < 10; i++) expect((await refresh()).status).toBe(401);
    expect((await refresh()).status).toBe(429);
  });

  it('logout: users behind one address (the BFF) are not throttled together', async () => {
    const out = (refreshToken: string) =>
      api(t.baseUrl, 'POST', '/auth/logout', undefined, { refreshToken });
    // 61 different sessions from one address: all revoked (204), none 429.
    for (let i = 0; i < 61; i++) {
      expect((await out(`session-${i}`)).status).toBe(204);
    }
  });

  it('logout: repeating one token is limited (10 per minute)', async () => {
    const out = () =>
      api(t.baseUrl, 'POST', '/auth/logout', undefined, {
        refreshToken: 'same-token',
      });
    for (let i = 0; i < 10; i++) expect((await out()).status).toBe(204);
    expect((await out()).status).toBe(429);
  });

  describe('deposit', () => {
    const deposit = (token: string, walletId: string) =>
      api(t.baseUrl, 'POST', `/wallets/${walletId}/deposit`, token, {
        amount: '1',
      });

    async function walletFor(token: string): Promise<string> {
      const res = await api(t.baseUrl, 'POST', '/wallets', token, {
        currency: 'USD',
      });
      return res.body.id;
    }

    it('is limited per user: 30 per minute, other users unaffected', async () => {
      const a = await registerUser(t.baseUrl);
      const b = await registerUser(t.baseUrl);
      const walletA = await walletFor(a);
      const walletB = await walletFor(b);
      for (let i = 0; i < 30; i++) {
        expect((await deposit(a, walletA)).status).toBe(201);
      }
      expect((await deposit(a, walletA)).status).toBe(429);
      expect((await deposit(b, walletB)).status).toBe(201);
    });

    it("unauthenticated junk neither gets 429 nor spends anyone's budget", async () => {
      const user = await registerUser(t.baseUrl);
      const wallet = await walletFor(user);
      for (let i = 0; i < 40; i++) {
        const res = await api(
          t.baseUrl,
          'POST',
          `/wallets/${wallet}/deposit`,
          'garbage-token',
          { amount: '1' },
        );
        expect(res.status).toBe(401);
      }
      expect((await deposit(user, wallet)).status).toBe(201);
    });
  });

  it('stores no email address in Redis keys', async () => {
    const email = fresh();
    await login(email);
    const keys = await redis.keys('rl:*');
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.join(' ')).not.toContain(email.split('@')[0]);
  });
});

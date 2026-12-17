import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { api, createTestApp, TestApp } from './helpers';

/**
 * Transfer-creation limit end to end: real HTTP stack, real Postgres and the
 * compose Redis (127.0.0.1:6379). Only this spec turns the limits on.
 */
describe('Transfer rate limit (integration, Redis)', () => {
  let t: TestApp;
  let redis: Redis;

  beforeAll(async () => {
    t = await createTestApp({ rateLimit: true });
    redis = new Redis({
      host: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
      port: Number(process.env.TEST_REDIS_PORT ?? 6379),
      password: process.env.TEST_REDIS_PASSWORD ?? 'dev-redis-password',
    });
  });
  afterAll(async () => {
    await t?.close();
    redis?.disconnect();
  });
  // Clear only our own namespace (ledger shares this Redis).
  beforeEach(async () => {
    const keys = await redis.keys('rl:payments:*');
    if (keys.length > 0) await redis.del(...keys);
    await t.sql.query('TRUNCATE transfer_steps, transfers, outbox CASCADE');
  });

  const body = () => ({
    fromWalletId: randomUUID(),
    toWalletIdentifier: 'bob@example.com',
    amount: '1.00',
    currency: 'USD',
  });
  const create = (token: string | undefined, key: string = randomUUID()) =>
    api(t.baseUrl, 'POST', '/transfers', token, body(), {
      'Idempotency-Key': key,
    });
  const count = async (table: string): Promise<number> =>
    Number((await t.sql.query(`SELECT count(*)::int AS n FROM ${table}`))[0].n);

  it('blocks the 21st create of a user with 429; other users are unaffected', async () => {
    const a = t.tokenFor(randomUUID());
    const b = t.tokenFor(randomUUID());
    for (let i = 0; i < 20; i++) expect((await create(a)).status).toBe(202);
    const blocked = await create(a);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after-user')).not.toBeNull();
    expect((await create(b)).status).toBe(202);
  });

  it('a 429 has no effect: no transfer row and no outbox event', async () => {
    const a = t.tokenFor(randomUUID());
    for (let i = 0; i < 20; i++) await create(a);
    const before = {
      transfers: await count('transfers'),
      outbox: await count('outbox'),
    };
    expect(before).toEqual({ transfers: 20, outbox: 20 });
    const blocked = await create(a, 'blocked-key');
    expect(blocked.status).toBe(429);
    expect({
      transfers: await count('transfers'),
      outbox: await count('outbox'),
    }).toEqual(before);
    expect(
      await t.sql.query(
        `SELECT 1 FROM transfers WHERE idempotency_key = 'blocked-key'`,
      ),
    ).toHaveLength(0);
  });

  it('parallel requests cannot overshoot the limit', async () => {
    const a = t.tokenFor(randomUUID());
    const results = await Promise.all(
      Array.from({ length: 40 }, () => create(a)),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 202)).toHaveLength(20);
    expect(statuses.filter((s) => s === 429)).toHaveLength(20);
    expect(await count('transfers')).toBe(20);
  });

  it('an idempotent replay spends budget too (documented)', async () => {
    const a = t.tokenFor(randomUUID());
    const first = await api(t.baseUrl, 'POST', '/transfers', a, body(), {
      'Idempotency-Key': 'same',
    });
    expect(first.status).toBe(202);
    // Same key, different body would be 422, so replay the exact body.
    const b = { ...body() };
    const send = () =>
      api(t.baseUrl, 'POST', '/transfers', a, b, { 'Idempotency-Key': 'r' });
    expect((await send()).status).toBe(202);
    for (let i = 0; i < 18; i++) expect((await send()).status).toBe(202);
    expect((await send()).status).toBe(429);
    expect(await count('transfers')).toBe(2); // 'same' + one 'r'
  });

  it("bad tokens get 401 and spend nobody's budget", async () => {
    const id = randomUUID();
    const a = t.tokenFor(id);
    for (let i = 0; i < 30; i++) {
      expect((await create('garbage-token')).status).toBe(401);
      expect((await create(undefined)).status).toBe(401);
    }
    expect((await create(a)).status).toBe(202);
    expect(await redis.get(`rl:payments:hits:${id}`)).toBeNull();
  });

  it('status polling is not limited', async () => {
    const a = t.tokenFor(randomUUID());
    const created = await create(a);
    for (let i = 0; i < 30; i++) {
      const res = await api(
        t.baseUrl,
        'GET',
        `/transfers/${created.body.id}`,
        a,
      );
      expect(res.status).toBe(200);
    }
  });

  it('keeps counters in its own Redis namespace and without raw ids elsewhere', async () => {
    // Only keys created by THIS request count: a developer's running compose
    // stack (ledger, BFF) shares the same Redis and owns other `rl:*` keys.
    const before = new Set(await redis.keys('rl:*'));
    await create(t.tokenFor(randomUUID()));
    const created = (await redis.keys('rl:*')).filter((k) => !before.has(k));
    expect(created.length).toBeGreaterThan(0);
    expect(created.filter((k) => !k.startsWith('rl:payments:'))).toEqual([]);
  });
});

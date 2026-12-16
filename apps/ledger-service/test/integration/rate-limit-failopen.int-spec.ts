import { randomUUID } from 'crypto';
import { api, createTestApp, TestApp } from './helpers';

/**
 * Redis outage policy (ADR 0006): limits fail open. Login and registration
 * must keep working when the counter store is unreachable.
 */
describe('Rate limits when Redis is down (integration)', () => {
  let t: TestApp;

  beforeAll(async () => {
    // Port 1: nothing listens there.
    t = await createTestApp({ rateLimit: true, redisPort: 1 });
  });
  afterAll(async () => {
    await t?.app.close();
  });

  it('keeps serving register and login, and never answers 429', async () => {
    const email = `down-${randomUUID()}@example.com`;
    const reg = await api(t.baseUrl, 'POST', '/auth/register', undefined, {
      email,
      password: 'password123',
    });
    expect(reg.status).toBe(201);
    // Far more than the 10/15 min email limit: nothing is counted.
    for (let i = 0; i < 15; i++) {
      const res = await api(t.baseUrl, 'POST', '/auth/login', undefined, {
        email,
        password: 'password123',
      });
      expect(res.status).toBe(201);
    }
  });
});

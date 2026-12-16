import { randomUUID } from 'crypto';
import { api, createTestApp, TestApp } from './helpers';

/** Redis outage policy (ADR 0006): limits fail open, transfers keep working. */
describe('Transfer rate limit when Redis is down (integration)', () => {
  let t: TestApp;

  beforeAll(async () => {
    // Port 1: nothing listens there.
    t = await createTestApp({ rateLimit: true, redisPort: 1 });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('keeps creating transfers and never answers 429', async () => {
    const token = t.tokenFor(randomUUID());
    // Well past the 20/min limit: nothing is counted while Redis is down.
    for (let i = 0; i < 25; i++) {
      const res = await api(
        t.baseUrl,
        'POST',
        '/transfers',
        token,
        {
          fromWalletId: randomUUID(),
          toWalletIdentifier: 'bob@example.com',
          amount: '1.00',
          currency: 'USD',
        },
        { 'Idempotency-Key': randomUUID() },
      );
      expect(res.status).toBe(202);
    }
  });
});

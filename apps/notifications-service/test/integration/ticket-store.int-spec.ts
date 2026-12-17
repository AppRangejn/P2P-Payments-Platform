import { randomBytes } from 'crypto';
import Redis from 'ioredis';
import { RedisTicketStore } from '../../src/realtime/ticket-store';

const options = {
  host: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_REDIS_PORT ?? 6379),
  password: process.env.TEST_REDIS_PASSWORD ?? 'dev-redis-password',
};

describe('RedisTicketStore (integration)', () => {
  // Two connections stand for two notifications instances behind a load balancer.
  const a = new Redis(options);
  const b = new Redis(options);
  const jti = () => randomBytes(16).toString('base64url');

  afterAll(() => {
    a.disconnect();
    b.disconnect();
  });

  it('a ticket is consumed once across instances, also when raced in parallel', async () => {
    const id = jti();
    const stores = [new RedisTicketStore(a), new RedisTicketStore(b)];
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => stores[i % 2].consume(id, 30)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('the marker expires with the ticket (no unbounded growth)', async () => {
    const id = jti();
    await new RedisTicketStore(a).consume(id, 30);
    const ttl = await a.ttl(`ws-ticket:${id}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);
  });

  it('rejects (fails closed) when Redis is unreachable', async () => {
    const dead = new Redis({
      host: '127.0.0.1',
      port: 1,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
      lazyConnect: true,
    });
    dead.on('error', () => undefined);
    await expect(
      new RedisTicketStore(dead).consume(jti(), 30),
    ).rejects.toThrow();
    dead.disconnect();
  });
});

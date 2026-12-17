import type Redis from 'ioredis';

/**
 * Single-use guard for WebSocket tickets (ADR 0011). `consume` returns true
 * exactly once per `jti`: the first caller wins, every later one (a replay,
 * a parallel duplicate, another instance) gets false.
 */
export interface TicketStore {
  consume(jti: string, ttlSeconds: number): Promise<boolean>;
}

export const TICKET_STORE = Symbol('TICKET_STORE');

/**
 * Shared by all instances through Redis: `SET key 1 NX EX ttl` is atomic, so
 * a ticket replayed against ANOTHER instance is refused as well. FAILS CLOSED:
 * when Redis cannot be reached the error propagates and the caller refuses
 * the connection, because accepting an unverifiable replay is worse than a
 * client retrying with a fresh ticket.
 */
export class RedisTicketStore implements TicketStore {
  constructor(private readonly redis: Redis) {}

  async consume(jti: string, ttlSeconds: number): Promise<boolean> {
    const ttl = Math.max(1, Math.ceil(ttlSeconds));
    const result = await this.redis.set(
      `ws-ticket:${jti}`,
      '1',
      'EX',
      ttl,
      'NX',
    );
    return result === 'OK';
  }
}

/** Single instance only (no REDIS_HOST: dev and tests); production requires Redis. */
export class LocalTicketStore implements TicketStore {
  private readonly seen = new Map<string, number>();

  async consume(jti: string, ttlSeconds: number): Promise<boolean> {
    const now = Date.now();
    for (const [id, until] of this.seen) {
      if (until <= now) this.seen.delete(id);
    }
    if (this.seen.has(jti)) return false;
    this.seen.set(jti, now + Math.max(1, ttlSeconds) * 1000);
    return true;
  }
}

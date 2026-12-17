import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { rateLimitFailOpen } from '../observability/metrics';

/**
 * Fixed-window counter, atomic in one Lua call (parallel requests cannot both
 * pass on the last free slot). Returns {hits, ttlMs}.
 */
const HIT_SCRIPT = `
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if hits == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {hits, ttl}
`;

export interface HitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

const WARN_EVERY_MS = 10_000;

/**
 * Redis-backed limiter shared by all BFF instances (ADR 0006/0010). Keys carry
 * the `rl:bff:` prefix: other services share this Redis and clear their own
 * `rl:*` keys in tests, so each owns a namespace.
 *
 * **Fails open** when Redis is down or slow (and counts it in
 * `bff_rate_limit_fail_open_total`): refusing every login and transfer
 * because Redis is down is the worse outage. Login stays protected by
 * ledger's own throttle (second layer), transfers by payments' per-user limit.
 */
@Injectable()
export class RateLimitService implements OnModuleDestroy {
  private readonly logger = new Logger('RateLimit');
  private readonly redis?: Redis;
  private lastWarnAt = 0;

  constructor(config: ConfigService) {
    if (config.get('RATE_LIMIT_ENABLED') === 'false') return;
    this.redis = new Redis({
      host: config.getOrThrow<string>('REDIS_HOST'),
      port: Number(config.get('REDIS_PORT') ?? 6379),
      password: config.get<string>('REDIS_PASSWORD') || undefined,
      // Never queue while disconnected: a request must not wait for Redis.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 250,
      connectTimeout: 1000,
      retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
    });
    this.redis.on('error', (err) => this.warn(`Redis error: ${err.message}`));
  }

  async hit(key: string, limit: number, windowMs: number): Promise<HitResult> {
    if (!this.redis) return { allowed: true, retryAfterSeconds: 0 };
    try {
      const [hits, ttl] = (await this.redis.eval(
        HIT_SCRIPT,
        1,
        `rl:bff:${key}`,
        windowMs,
      )) as [number, number];
      return {
        allowed: hits <= limit,
        retryAfterSeconds: Math.max(1, Math.ceil(ttl / 1000)),
      };
    } catch (err) {
      rateLimitFailOpen.inc();
      this.warn(`Rate limit skipped, Redis unavailable: ${String(err)}`);
      return { allowed: true, retryAfterSeconds: 0 };
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.redis?.disconnect();
  }

  private warn(message: string): void {
    const now = Date.now();
    if (now - this.lastWarnAt < WARN_EVERY_MS) return;
    this.lastWarnAt = now;
    this.logger.warn(message);
  }
}

import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ThrottlerStorage } from '@nestjs/throttler';
import { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import Redis from 'ioredis';

/**
 * Fixed-window counter with blocking, atomic in one Lua call (parallel
 * requests cannot both pass on the last free slot).
 *
 *   KEYS[1] hits counter   KEYS[2] block marker
 *   ARGV[1] window ms      ARGV[2] limit      ARGV[3] block ms
 *
 * While blocked, requests do not increase the counter: a client that keeps
 * hammering does not extend its own block. Returns
 * {hits, windowTtlMs, blocked(0|1), blockTtlMs}.
 */
const INCREMENT_SCRIPT = `
local blockTtl = redis.call('PTTL', KEYS[2])
if blockTtl > 0 then
  local current = tonumber(redis.call('GET', KEYS[1]) or '0')
  return {current, redis.call('PTTL', KEYS[1]), 1, blockTtl}
end
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if hits == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
if hits > tonumber(ARGV[2]) then
  redis.call('SET', KEYS[2], '1', 'PX', ARGV[3])
  return {hits, ttl, 1, tonumber(ARGV[3])}
end
return {hits, ttl, 0, 0}
`;

/** Result used when limits are off or Redis cannot be reached. */
const ALLOWED: ThrottlerStorageRecord = {
  totalHits: 0,
  timeToExpire: 0,
  isBlocked: false,
  timeToBlockExpire: 0,
};

const FAIL_OPEN_LOG_EVERY_MS = 10_000;

/**
 * Redis-backed counters shared by all payments instances (ADR 0006).
 *
 * Keys carry the `rl:payments:` prefix: ledger shares the same Redis and its
 * tests clear `rl:*` keys, so each service owns its own namespace.
 *
 * **Fails open**: if Redis is down or slow, requests are allowed and a
 * warning is logged (at most one per 10 s). The alternative would make
 * transfer creation unavailable whenever Redis is, which is a worse outage
 * than a temporarily missing flood limit. `failOpenCount` makes the gap visible
 * (to be exported as a metric once observability exists).
 */
@Injectable()
export class RedisThrottlerStorage
  implements ThrottlerStorage, OnModuleDestroy
{
  private readonly logger = new Logger('RateLimit');
  private readonly redis?: Redis;
  private lastWarnAt = 0;
  failOpenCount = 0;

  constructor(config: ConfigService) {
    if (config.get('RATE_LIMIT_ENABLED') === 'false') return;
    this.redis = new Redis({
      host: config.getOrThrow<string>('REDIS_HOST'),
      port: Number(config.get('REDIS_PORT') ?? 6379),
      password: config.get<string>('REDIS_PASSWORD') || undefined,
      // Never queue commands while disconnected: a request must not wait for
      // Redis. Fail fast, then fail open.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 250,
      connectTimeout: 1000,
      retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
    });
    // Without a listener an unreachable Redis would crash the process.
    this.redis.on('error', (err) => this.warn(`Redis error: ${err.message}`));
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
  ): Promise<ThrottlerStorageRecord> {
    if (!this.redis) return ALLOWED;
    try {
      const [hits, windowMs, blocked, blockMs] = (await this.redis.eval(
        INCREMENT_SCRIPT,
        2,
        `rl:payments:hits:${key}`,
        `rl:payments:block:${key}`,
        ttl,
        limit,
        blockDuration,
      )) as [number, number, number, number];
      return {
        totalHits: hits,
        timeToExpire: Math.ceil(Math.max(windowMs, 0) / 1000),
        isBlocked: blocked === 1,
        timeToBlockExpire: Math.ceil(Math.max(blockMs, 0) / 1000),
      };
    } catch (err) {
      this.failOpenCount++;
      this.warn(`Rate limit skipped, Redis unavailable: ${String(err)}`);
      return ALLOWED;
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.redis?.disconnect();
  }

  private warn(message: string): void {
    const now = Date.now();
    if (now - this.lastWarnAt < FAIL_OPEN_LOG_EVERY_MS) return;
    this.lastWarnAt = now;
    this.logger.warn(message);
  }
}

import { ExecutionContext, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { RedisThrottlerStorage } from './redis-throttler.storage';
import {
  RATE_LIMIT_NAMES,
  THROTTLER_NAMES,
  ThrottlerName,
} from './rate-limit.policy';

@Module({
  providers: [RedisThrottlerStorage],
  exports: [RedisThrottlerStorage],
})
class RateLimitStorageModule {}

/**
 * Rate limiting (ADR 0006): `@nestjs/throttler` with a Redis store.
 *
 * Not an APP_GUARD on purpose: controllers opt in with
 * `@UseGuards(ThrottlerGuard)` and `@RateLimit(...)`, and money routes put it
 * AFTER `JwtAuthGuard`, so unauthenticated junk cannot burn a user's budget.
 * Only transfer creation is limited (spec §4.3); status polling is not.
 */
@Module({
  imports: [
    ThrottlerModule.forRootAsync({
      imports: [RateLimitStorageModule],
      inject: [ConfigService, RedisThrottlerStorage],
      useFactory: (config: ConfigService, storage: RedisThrottlerStorage) => {
        const reflector = new Reflector();
        const enabled = config.get('RATE_LIMIT_ENABLED') !== 'false';
        // A throttler applies to a route only if the route's @RateLimit names it.
        const appliesTo =
          (name: ThrottlerName) => (context: ExecutionContext) => {
            if (!enabled) return true;
            const names =
              reflector.getAllAndOverride<string[]>(RATE_LIMIT_NAMES, [
                context.getHandler(),
                context.getClass(),
              ]) ?? [];
            return !names.includes(name);
          };
        return {
          storage,
          errorMessage: 'Too many requests, retry later',
          // Placeholder limits: every route overrides them via @RateLimit.
          throttlers: THROTTLER_NAMES.map((name) => ({
            name,
            limit: 1,
            ttl: 1000,
            skipIf: appliesTo(name),
          })),
        };
      },
    }),
  ],
  exports: [ThrottlerModule],
})
export class RateLimitModule {}

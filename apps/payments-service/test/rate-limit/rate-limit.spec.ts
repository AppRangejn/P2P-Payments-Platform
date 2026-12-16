import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { ThrottlerGuard } from '@nestjs/throttler';
import { JwtAuthGuard } from '../../src/auth/jwt-auth.guard';
import {
  RATE_LIMIT_NAMES,
  RATE_LIMITS,
  userTracker,
} from '../../src/rate-limit/rate-limit.policy';
import { RedisThrottlerStorage } from '../../src/rate-limit/redis-throttler.storage';
import { TransfersController } from '../../src/transfers/transfers.controller';

const config = (values: Record<string, unknown>) =>
  ({
    get: (k: string) => values[k],
    getOrThrow: (k: string) => values[k],
  }) as unknown as ConfigService;

describe('rate-limit policy', () => {
  it('keys limits by the authenticated user id', () => {
    expect(userTracker({ user: { userId: 'u-1' } })).toBe('u-1');
    expect(userTracker({})).toBe('anonymous');
    expect(userTracker({ user: { userId: 42 } })).toBe('anonymous');
  });

  it('the limiter runs after authentication (bad tokens spend no budget)', () => {
    const classGuards = Reflect.getMetadata('__guards__', TransfersController);
    const methodGuards = Reflect.getMetadata(
      '__guards__',
      TransfersController.prototype.create,
    );
    expect(classGuards).toContain(JwtAuthGuard);
    expect(methodGuards).toContain(ThrottlerGuard);
  });

  it('keeps the limit we documented', () => {
    expect(RATE_LIMITS.createTransfer.user).toEqual({
      limit: 20,
      ttl: 60_000,
    });
  });

  it('POST /transfers is limited per user; status polling is not', () => {
    expect(
      Reflect.getMetadata(
        RATE_LIMIT_NAMES,
        TransfersController.prototype.create,
      ),
    ).toEqual(['user']);
    expect(
      Reflect.getMetadata(
        RATE_LIMIT_NAMES,
        TransfersController.prototype.getStatus,
      ),
    ).toBeUndefined();
  });
});

describe('RedisThrottlerStorage', () => {
  it('allows everything and never connects when limits are off', async () => {
    const storage = new RedisThrottlerStorage(
      config({ RATE_LIMIT_ENABLED: 'false' }),
    );
    await expect(storage.increment('k', 1000, 1, 1000)).resolves.toEqual(
      expect.objectContaining({ isBlocked: false, totalHits: 0 }),
    );
    expect(storage.failOpenCount).toBe(0);
  });

  it('fails open (and counts it) when Redis is unreachable', async () => {
    const storage = new RedisThrottlerStorage(
      config({
        RATE_LIMIT_ENABLED: 'true',
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: 1, // nothing listens here
      }),
    );
    try {
      const record = await storage.increment('k', 1000, 1, 1000);
      expect(record.isBlocked).toBe(false);
      expect(storage.failOpenCount).toBe(1);
    } finally {
      await storage.onModuleDestroy();
    }
  });
});

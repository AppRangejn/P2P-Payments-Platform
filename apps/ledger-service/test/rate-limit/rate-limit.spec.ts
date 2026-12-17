import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { AuthController } from '../../src/auth/auth.controller';
import { validateEnv } from '../../src/config/env.validation';
import {
  emailTracker,
  RATE_LIMIT_NAMES,
  RATE_LIMITS,
  tokenTracker,
  userTracker,
} from '../../src/rate-limit/rate-limit.policy';
import { RedisThrottlerStorage } from '../../src/rate-limit/redis-throttler.storage';
import { WalletsController } from '../../src/wallets/wallets.controller';

const config = (values: Record<string, unknown>) =>
  ({
    get: (k: string) => values[k],
    getOrThrow: (k: string) => values[k],
  }) as unknown as ConfigService;

describe('rate-limit trackers', () => {
  it('treats emails case- and whitespace-insensitively', () => {
    const a = emailTracker({ body: { email: 'Alice@Example.com' } });
    const b = emailTracker({ body: { email: '  alice@example.COM ' } });
    expect(a).toBe(b);
    expect(emailTracker({ body: { email: 'bob@example.com' } })).not.toBe(a);
  });

  it('hashes the email: the key carries no address', () => {
    const key = emailTracker({ body: { email: 'alice@example.com' } });
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain('alice');
  });

  it('puts missing or non-string emails into one shared bucket', () => {
    const empty = emailTracker({ body: {} });
    expect(emailTracker({})).toBe(empty);
    expect(emailTracker({ body: { email: 42 } })).toBe(empty);
    expect(emailTracker({ body: { email: ['a@b.c'] } })).toBe(empty);
  });

  it('keys logout limits by a hash of the refresh token, never the token itself', () => {
    const a = tokenTracker({ body: { refreshToken: 'tok-a' } });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenTracker({ body: { refreshToken: 'tok-b' } })).not.toBe(a);
    expect(tokenTracker({ body: { refreshToken: 'tok-a' } })).toBe(a);
    // Junk shares one bucket; it is a 400/204 anyway.
    expect(tokenTracker({})).toBe(tokenTracker({ body: { refreshToken: 7 } }));
  });

  it('keys money limits by the authenticated user id', () => {
    expect(userTracker({ user: { userId: 'u-1' } })).toBe('u-1');
    expect(userTracker({})).toBe('anonymous');
  });
});

describe('rate-limit coverage', () => {
  const routes = (proto: object): string[] =>
    Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor');

  it('every AuthController route declares a policy (incl. refresh)', () => {
    const names = routes(AuthController.prototype);
    expect(names.sort()).toEqual(['login', 'logout', 'refresh', 'register']);
    for (const n of names) {
      const declared = Reflect.getMetadata(
        RATE_LIMIT_NAMES,
        (AuthController.prototype as never)[n],
      );
      expect(declared).toContain('ip');
    }
  });

  it('login is limited by address and by email', () => {
    const declared = Reflect.getMetadata(
      RATE_LIMIT_NAMES,
      AuthController.prototype.login,
    );
    expect([...declared].sort()).toEqual(['email', 'ip']);
  });

  // Review finding (ultrareview): every BFF logout shares one socket address,
  // so a tight per-address limit silently stopped revocation under load.
  it('logout is limited per token; the address limit is only a high flood backstop', () => {
    const declared = Reflect.getMetadata(
      RATE_LIMIT_NAMES,
      AuthController.prototype.logout,
    );
    expect([...declared].sort()).toEqual(['ip', 'token']);
    expect(RATE_LIMITS.logout.ip.limit).toBeGreaterThanOrEqual(1000);
    expect(RATE_LIMITS.logout.token).toEqual({ limit: 10, ttl: 60_000 });
  });

  // Audit finding: all BFF calls share one socket address, so a tight
  // per-address limit on register/login/refresh let one client lock every
  // other user out. The per-client limit lives in the BFF; here the address
  // limit is only a flood backstop and the real limits are per email/token.
  it('address limits on BFF-fronted auth routes are high backstops, not per-user limits', () => {
    expect(RATE_LIMITS.register.ip.limit).toBeGreaterThanOrEqual(1000);
    expect(RATE_LIMITS.login.ip.limit).toBeGreaterThanOrEqual(1000);
    expect(RATE_LIMITS.refresh.ip.limit).toBeGreaterThanOrEqual(1000);
  });

  it('refresh is limited per token as well as per address', () => {
    const declared = Reflect.getMetadata(
      RATE_LIMIT_NAMES,
      AuthController.prototype.refresh,
    );
    expect([...declared].sort()).toEqual(['ip', 'token']);
    expect(RATE_LIMITS.refresh.token).toEqual({ limit: 10, ttl: 60_000 });
  });

  it('deposit and withdraw are limited per user', () => {
    for (const n of ['deposit', 'withdraw'] as const) {
      expect(
        Reflect.getMetadata(RATE_LIMIT_NAMES, WalletsController.prototype[n]),
      ).toEqual(['user']);
    }
  });

  it('keeps the limits we documented', () => {
    expect(RATE_LIMITS.login.email).toEqual({ limit: 10, ttl: 900_000 });
    expect(RATE_LIMITS.register.ip.ttl).toBe(3_600_000);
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

describe('env validation: rate limits', () => {
  const base = {
    DATABASE_HOST: 'h',
    DATABASE_USER: 'u',
    DATABASE_PASSWORD: 'p',
    DATABASE_NAME: 'n',
    JWT_ACCESS_PRIVATE_KEY_FILE: '/k',
    SERVICE_TOKEN_PUBLIC_KEY_FILES: '/s',
    JWT_REFRESH_SECRET_FILE: '/r',
    OUTBOX_RELAY_INTERVAL_MS: '0',
  };

  it('requires a Redis host while limits are on (the default)', () => {
    expect(() => validateEnv({ ...base })).toThrow(/REDIS_HOST/);
    expect(() => validateEnv({ ...base, REDIS_HOST: 'redis' })).not.toThrow();
  });

  it('does not need Redis when limits are explicitly off', () => {
    expect(() =>
      validateEnv({ ...base, RATE_LIMIT_ENABLED: 'false' }),
    ).not.toThrow();
  });

  it('refuses to switch limits off in production', () => {
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        RATE_LIMIT_ENABLED: 'false',
      }),
    ).toThrow(/not allowed in production/);
    expect(() =>
      validateEnv({ ...base, NODE_ENV: 'production', REDIS_HOST: 'redis' }),
    ).not.toThrow();
  });

  it('rejects anything but "true"/"false" (no accidental "off")', () => {
    expect(() =>
      validateEnv({ ...base, REDIS_HOST: 'r', RATE_LIMIT_ENABLED: '0' }),
    ).toThrow(/RATE_LIMIT_ENABLED/);
  });
});

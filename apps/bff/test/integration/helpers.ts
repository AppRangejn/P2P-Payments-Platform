import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Redis from 'ioredis';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import { FakeUpstream } from '../support/fake-upstream';
import { TestIssuer, USER_A } from '../support/tokens';

export const issuer = new TestIssuer();
export const ORIGIN = 'http://localhost:3000';
/** Headers every state-changing browser call must carry (CSRF guard). */
export const CSRF = { Origin: ORIGIN, 'X-Requested-With': 'bff' };

export interface Harness {
  app: INestApplication;
  ledger: FakeUpstream;
  payments: FakeUpstream;
  notifications: FakeUpstream;
  http: () => ReturnType<typeof request>;
  close: () => Promise<void>;
}

/** Redis of the compose stack (host port 6379, dev password) for rate limits. */
export function testRedis(): Redis {
  return new Redis({
    host: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
    port: Number(process.env.TEST_REDIS_PORT ?? 6379),
    password: process.env.TEST_REDIS_PASSWORD ?? 'dev-redis-password',
    lazyConnect: false,
    maxRetriesPerRequest: 1,
  });
}

/** Removes only the BFF's own counters; other services share this Redis. */
export async function clearRateLimits(redis: Redis): Promise<void> {
  const keys = await redis.keys('rl:bff:*');
  if (keys.length > 0) await redis.del(...keys);
}

export async function boot(
  overrides: Record<string, string> = {},
): Promise<Harness> {
  const ledger = new FakeUpstream();
  const payments = new FakeUpstream();
  const notifications = new FakeUpstream();
  await Promise.all([ledger.start(), payments.start(), notifications.start()]);

  const dir = mkdtempSync(join(tmpdir(), 'bff-keys-'));
  const keyFile = join(dir, 'access.pub');
  writeFileSync(
    keyFile,
    issuer.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  );
  Object.assign(process.env, {
    PORT: '3004',
    LEDGER_SERVICE_URL: ledger.url,
    PAYMENTS_SERVICE_URL: payments.url,
    NOTIFICATIONS_SERVICE_URL: notifications.url,
    CORS_ORIGINS: ORIGIN,
    COOKIE_SECURE: 'false',
    TRUST_PROXY_HOPS: '0',
    REDIS_HOST: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
    REDIS_PORT: process.env.TEST_REDIS_PORT ?? '6379',
    REDIS_PASSWORD: process.env.TEST_REDIS_PASSWORD ?? 'dev-redis-password',
    RATE_LIMIT_ENABLED: 'true',
    SWAGGER_ENABLED: 'false',
    UPSTREAM_TIMEOUT_MS: '400',
    UPSTREAM_RETRIES: '2',
    BREAKER_FAILURES: '50',
    JWT_ACCESS_PUBLIC_KEY_FILES: keyFile,
    ...overrides,
  });

  // Imported after the environment is set: ConfigModule validates it at load.
  const { AppModule } = await import('../../src/app.module');
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  await app.init();

  return {
    app,
    ledger,
    payments,
    notifications,
    http: () => request(app.getHttpServer()),
    close: async () => {
      await app.close();
      await Promise.all([ledger.stop(), payments.stop(), notifications.stop()]);
    },
  };
}

/** A ledger-signed token pair like `/auth/login` returns. */
export function tokenPair(userId = USER_A, role = 'user') {
  return {
    accessToken: issuer.sign({ sub: userId, role }, { expiresIn: 900 }),
    refreshToken: issuer.sign(
      { sub: userId, typ: 'refresh' },
      { expiresIn: 86400 },
    ),
  };
}

export function cookieHeader(pair: {
  accessToken: string;
  refreshToken?: string;
}): string {
  return `bff_at=${encodeURIComponent(pair.accessToken)}`;
}

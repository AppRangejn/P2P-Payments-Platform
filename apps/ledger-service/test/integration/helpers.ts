import { INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { AuthModule } from '../../src/auth/auth.module';
import { User } from '../../src/auth/entities/user.entity';
import { WalletsModule } from '../../src/wallets/wallets.module';
import { AdminModule } from '../../src/admin/admin.module';
import { InternalModule } from '../../src/internal/internal.module';
import { Wallet } from '../../src/wallets/entities/wallet.entity';
import { postgresOptions } from '../../src/database/postgres-options';
import { migrations } from '../../src/migrations';
import { TestKeys, writeTestKeys } from '../support/keys';

/**
 * Integration-test harness: the real ledger HTTP stack (controllers, guards,
 * validation pipe, TypeORM) against a real Postgres database.
 *
 * Uses a dedicated database (default `ledger_test` on the compose ledger-db,
 * 127.0.0.1:5433) that is created on demand and whose schema is dropped and
 * rebuilt from the real migrations for every test file, so dev data is never
 * touched and the tests run on the schema production gets.
 */
const db = {
  host: process.env.TEST_DATABASE_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_DATABASE_PORT ?? 5433),
  user: process.env.TEST_DATABASE_USER ?? 'ledger',
  password: process.env.TEST_DATABASE_PASSWORD ?? 'ledger',
  database: process.env.TEST_DATABASE_NAME ?? 'ledger_test',
};

async function ensureDatabase(): Promise<void> {
  const admin = new DataSource({
    type: 'postgres',
    host: db.host,
    port: db.port,
    username: db.user,
    password: db.password,
    database: 'postgres',
  });
  await admin.initialize();
  try {
    const rows: unknown[] = await admin.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [db.database],
    );
    if (rows.length === 0) {
      // Identifier cannot be a bind parameter; the name comes from test config only.
      await admin.query(`CREATE DATABASE "${db.database.replace(/"/g, '')}"`);
    }
  } finally {
    await admin.destroy();
  }
}

/** DataSource options for direct SQL against the test database. */
export function testDataSource(
  migrationList: Array<(typeof migrations)[number]> = migrations,
): DataSource {
  return new DataSource({
    ...postgresOptions({
      host: db.host,
      port: db.port,
      username: db.user,
      password: db.password,
      database: db.database,
      poolMax: 2,
    }),
    migrations: migrationList,
  });
}

/**
 * Empties the throwaway test database and re-applies the migrations
 * (all of them, or only the first `upTo` to test a later one on old data).
 */
export async function resetDatabase(upTo = migrations.length): Promise<void> {
  await ensureDatabase();
  const ds = testDataSource(migrations.slice(0, upTo));
  await ds.initialize();
  try {
    await ds.query('DROP SCHEMA public CASCADE');
    await ds.query('CREATE SCHEMA public');
    await ds.runMigrations({ transaction: 'each' });
  } finally {
    await ds.destroy();
  }
}

export interface TestApp {
  app: INestApplication;
  baseUrl: string;
  /** Keys of this app instance, e.g. to sign service tokens in tests. */
  keys: TestKeys;
}

const redis = {
  host: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_REDIS_PORT ?? 6379),
  // Compose default; override with TEST_REDIS_PASSWORD if the root .env does.
  password: process.env.TEST_REDIS_PASSWORD ?? 'dev-redis-password',
};

/**
 * `rateLimit: true` turns the real Redis-backed limits on (only the rate-limit
 * spec does). Everything else registers many users from one address and
 * would trip them, so they are off by default.
 */
export async function createTestApp(
  opts: { rateLimit?: boolean; redisPort?: number } = {},
): Promise<TestApp> {
  process.env.RATE_LIMIT_ENABLED = opts.rateLimit ? 'true' : 'false';
  process.env.REDIS_HOST = redis.host;
  process.env.REDIS_PORT = String(opts.redisPort ?? redis.port);
  process.env.REDIS_PASSWORD = redis.password;
  // Fresh ES256 keys per test file, written to a temp dir and passed the same
  // way production gets them (file paths in env, ADR 0005).
  const keys = writeTestKeys();
  Object.assign(process.env, keys.env);
  // The expiry job is driven by hand in tests (HoldExpiryWorker.runOnce).
  process.env.HOLD_EXPIRY_INTERVAL_MS = '0';
  await resetDatabase();

  // Mirrors AppModule, but points TypeORM at the throwaway test database.
  @Module({
    imports: [
      // Same connection options as the app (src/database/postgres-options).
      TypeOrmModule.forRoot({
        ...postgresOptions({
          host: db.host,
          port: db.port,
          username: db.user,
          password: db.password,
          database: db.database,
          poolMax: 20,
        }),
        entities: [User, Wallet],
      }),
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      AuthModule,
      WalletsModule,
      InternalModule,
      AdminModule,
    ],
  })
  class TestAppModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [TestAppModule],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  // Same pipe configuration as src/main.ts.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  await app.listen(0, '127.0.0.1');
  return { app, baseUrl: await app.getUrl(), keys };
}

export interface ApiResponse {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  headers: Headers;
}

export async function api(
  baseUrl: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<ApiResponse> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON body, keep raw text
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

/** Registers a fresh user and returns its access token. */
export async function registerUser(baseUrl: string): Promise<string> {
  const res = await api(baseUrl, 'POST', '/auth/register', undefined, {
    email: `user-${randomUUID()}@example.com`,
    password: 'password123',
  });
  if (res.status !== 201) {
    throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.accessToken;
}

/**
 * Creates (or returns) the caller's USD wallet, optionally funded.
 * `initialDeposit` is in major units; it is sent as a decimal string, the
 * API contract since the event-sourcing refactor.
 */
export async function createWallet(
  baseUrl: string,
  token: string,
  initialDeposit = 0,
): Promise<string> {
  const created = await api(baseUrl, 'POST', '/wallets', token, {
    currency: 'USD',
  });
  if (created.status !== 201) {
    throw new Error(`create wallet failed: ${created.status}`);
  }
  if (initialDeposit > 0) {
    const dep = await api(
      baseUrl,
      'POST',
      `/wallets/${created.body.id}/deposit`,
      token,
      { amount: String(initialDeposit) },
    );
    if (dep.status !== 201) throw new Error(`deposit failed: ${dep.status}`);
  }
  return created.body.id;
}

/**
 * Registers a user, promotes it to admin directly in the database (there is
 * deliberately no API for that) and logs in again, because the role travels
 * in the signed access token.
 */
export async function adminToken(
  baseUrl: string,
  ds: DataSource,
): Promise<string> {
  const email = `admin-${randomUUID()}@example.com`;
  const password = 'password123';
  const reg = await api(baseUrl, 'POST', '/auth/register', undefined, {
    email,
    password,
  });
  if (reg.status !== 201) throw new Error(`register failed: ${reg.status}`);
  await ds.query(`UPDATE "users" SET "role" = 'admin' WHERE "email" = $1`, [
    email,
  ]);
  const login = await api(baseUrl, 'POST', '/auth/login', undefined, {
    email,
    password,
  });
  return login.body.accessToken;
}

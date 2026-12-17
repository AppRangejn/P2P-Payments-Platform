import { INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { generateKeyPairSync, KeyObject } from 'crypto';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DataSource } from 'typeorm';
import { keyId } from '../../src/auth/keys';
import { ACCESS_TOKEN } from '../../src/auth/token-keys';
import { postgresOptions } from '../../src/database/postgres-options';
import { validateEnv } from '../../src/config/env.validation';
import { SagaModule } from '../../src/saga/saga.module';
import { SplitModule } from '../../src/split/split.module';
import { TransfersModule } from '../../src/transfers/transfers.module';

/**
 * Integration harness: the real payments HTTP stack (guard, pipe, service,
 * TypeORM) on a real Postgres database. Uses a dedicated `payments_test`
 * database on the compose payments-db (127.0.0.1:5434), created on demand and
 * rebuilt from the real migrations for every test file. Keys are throwaway
 * ES256 pairs, passed the same way production gets them (file paths).
 */
const db = {
  host: process.env.TEST_DATABASE_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_DATABASE_PORT ?? 5434),
  user: process.env.TEST_DATABASE_USER ?? 'payments',
  password: process.env.TEST_DATABASE_PASSWORD ?? 'payments',
  database: process.env.TEST_DATABASE_NAME ?? 'payments_test',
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
      // Identifier cannot be a bind parameter; the name is test config only.
      await admin.query(`CREATE DATABASE "${db.database.replace(/"/g, '')}"`);
    }
  } finally {
    await admin.destroy();
  }
}

export function testDataSource(): DataSource {
  return new DataSource({
    ...postgresOptions({
      host: db.host,
      port: db.port,
      username: db.user,
      password: db.password,
      database: db.database,
      poolMax: 2,
    }),
  });
}

/** Empties the throwaway database and applies all real migrations. */
export async function resetDatabase(): Promise<void> {
  await ensureDatabase();
  const ds = testDataSource();
  await ds.initialize();
  try {
    await ds.query('DROP SCHEMA public CASCADE');
    await ds.query('CREATE SCHEMA public');
    await ds.runMigrations({ transaction: 'each' });
  } finally {
    await ds.destroy();
  }
}

interface KeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  kid: string;
}

function pair(): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  return { privateKey, publicKey, kid: keyId(publicKey) };
}

export interface TestApp {
  app: INestApplication;
  baseUrl: string;
  /** Signs a user access token like ledger would (ES256, pinned iss/aud). */
  tokenFor(userId: string, role?: string, email?: string): string;
  /** Direct SQL access to the test database. */
  sql: DataSource;
  close(): Promise<void>;
}

const redis = {
  host: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_REDIS_PORT ?? 6379),
  // Compose default; override with TEST_REDIS_PASSWORD if the root .env does.
  password: process.env.TEST_REDIS_PASSWORD ?? 'dev-redis-password',
};

export interface TestAppOptions {
  /**
   * Turns the real Redis-backed limits on (only the rate-limit spec does).
   * `redisPort` points them at a dead port to test the fail-open policy.
   */
  rateLimit?: boolean;
  redisPort?: number;
  /** Wires the saga (worker, executor, ledger client) to this ledger URL. */
  saga?: { ledgerUrl: string; env?: Record<string, string> };
  /**
   * Key material shared with a REAL ledger-service (e2e): payments then
   * verifies the tokens ledger issues and signs service tokens ledger trusts.
   * Without it, throwaway pairs are generated and `tokenFor` signs the tokens.
   */
  keys?: { accessPublicPem: string; servicePrivatePem: string };
}

export async function createTestApp(
  options: TestAppOptions = {},
): Promise<TestApp> {
  const access = pair();
  const service = pair();
  const dir = mkdtempSync(join(tmpdir(), 'payments-keys-'));
  const file = (name: string, content: string) => {
    const path = join(dir, name);
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  };
  Object.assign(process.env, {
    JWT_ACCESS_PUBLIC_KEY_FILES: file(
      'access.pub',
      options.keys?.accessPublicPem ??
        access.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    ),
    SERVICE_TOKEN_PRIVATE_KEY_FILE: file(
      'service.key',
      options.keys?.servicePrivatePem ??
        service.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    ),
    SAGA_DEADLINE_SECONDS: '120',
  });
  await resetDatabase();

  @Module({
    imports: [
      TypeOrmModule.forRoot({
        ...postgresOptions({
          host: db.host,
          port: db.port,
          username: db.user,
          password: db.password,
          database: db.database,
          // Parallel-duplicate tests need more connections than 1 per request.
          poolMax: 30,
        }),
      }),
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        // Same validation and defaults as production; the worker is driven
        // by the tests (tick), not by a timer, unless a test turns it on.
        load: [
          () => ({
            ...validateEnv({
              DATABASE_HOST: db.host,
              DATABASE_USER: db.user,
              DATABASE_PASSWORD: db.password,
              DATABASE_NAME: db.database,
              LEDGER_SERVICE_URL:
                options.saga?.ledgerUrl ?? 'http://127.0.0.1:1',
              JWT_ACCESS_PUBLIC_KEY_FILES:
                process.env.JWT_ACCESS_PUBLIC_KEY_FILES,
              SERVICE_TOKEN_PRIVATE_KEY_FILE:
                process.env.SERVICE_TOKEN_PRIVATE_KEY_FILE,
              WORKER_ENABLED: 'false',
              // Tests call the reminder job's tick() themselves.
              SPLIT_REMINDERS_ENABLED: 'false',
              // Tests drive the relay themselves (or not at all).
              OUTBOX_RELAY_INTERVAL_MS: '0',
              RETENTION_INTERVAL_MS: '0',
              RATE_LIMIT_ENABLED: options.rateLimit ? 'true' : 'false',
              REDIS_HOST: redis.host,
              REDIS_PORT: String(options.redisPort ?? redis.port),
              REDIS_PASSWORD: redis.password,
              ...options.saga?.env,
            }),
          }),
        ],
      }),
      TransfersModule,
      ...(options.saga ? [SplitModule] : []),
      ...(options.saga ? [SagaModule] : []),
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

  const sql = testDataSource();
  await sql.initialize();
  const jwt = new JwtService();
  const privatePem = access.privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();
  return {
    app,
    baseUrl: await app.getUrl(),
    sql,
    tokenFor: (userId, role = 'user', email) =>
      jwt.sign(email ? { role, email } : { role }, {
        privateKey: privatePem,
        algorithm: ACCESS_TOKEN.algorithm,
        issuer: ACCESS_TOKEN.issuer,
        audience: ACCESS_TOKEN.audience,
        subject: userId,
        expiresIn: 300,
        keyid: access.kid,
      }),
    close: async () => {
      await sql.destroy();
      await app.close();
    },
  };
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

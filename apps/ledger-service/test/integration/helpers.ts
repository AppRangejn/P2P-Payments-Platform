import { INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { AuthModule } from '../../src/auth/auth.module';
import { User } from '../../src/auth/entities/user.entity';
import { WalletsModule } from '../../src/wallets/wallets.module';
import { Wallet } from '../../src/wallets/entities/wallet.entity';
import { postgresOptions } from '../../src/database/postgres-options';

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

/** Empties the throwaway test database and re-applies all migrations. */
async function resetDatabase(): Promise<void> {
  const ds = new DataSource(
    postgresOptions({
      host: db.host,
      port: db.port,
      username: db.user,
      password: db.password,
      database: db.database,
      poolMax: 2,
    }),
  );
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
}

export async function createTestApp(): Promise<TestApp> {
  // Secrets are read by the auth module at construction / signing time.
  process.env.JWT_ACCESS_SECRET = 'int-test-access';
  process.env.JWT_REFRESH_SECRET = 'int-test-refresh';
  await ensureDatabase();
  await resetDatabase();

  // Mirrors AppModule, but points TypeORM at the throwaway test database.
  @Module({
    imports: [
      TypeOrmModule.forRoot({
        type: 'postgres',
        host: db.host,
        port: db.port,
        username: db.user,
        password: db.password,
        database: db.database,
        entities: [User, Wallet],
        synchronize: false,
      }),
      AuthModule,
      WalletsModule,
    ],
  })
  class TestAppModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [TestAppModule],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  // Same pipe configuration as src/main.ts.
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  return { app, baseUrl: await app.getUrl() };
}

export interface ApiResponse {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

export async function api(
  baseUrl: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<ApiResponse> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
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
  return { status: res.status, body: parsed };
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

/** Creates (or returns) the caller's USD wallet, optionally funded. */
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
      { amount: initialDeposit },
    );
    if (dep.status !== 201) throw new Error(`deposit failed: ${dep.status}`);
  }
  return created.body.id;
}

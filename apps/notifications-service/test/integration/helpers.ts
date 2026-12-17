import { INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { randomUUID } from 'crypto';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DataSource } from 'typeorm';
import { ActivityModule } from '../../src/activity/activity.module';
import { AuthModule } from '../../src/auth/auth.module';
import { validateEnv } from '../../src/config/env.validation';
import { ConsumerModule } from '../../src/consumer/consumer.module';
import { postgresOptions } from '../../src/database/postgres-options';
import { RealtimeModule } from '../../src/realtime/realtime.module';
import { RetentionModule } from '../../src/retention/retention.module';
import { TestIssuer } from '../support/tokens';

/**
 * Integration harness: the real notifications stack (consumer, repository,
 * REST, WebSocket) on a real Postgres database (`notifications_test` on the
 * compose notifications-db, 127.0.0.1:5435, created on demand and rebuilt from
 * the real migrations), the compose Kafka (host listener localhost:9094) and
 * the compose Redis. Topics are private to a test run: the broker has
 * auto-create disabled and the shared topics must not receive test traffic.
 */
const db = {
  host: process.env.TEST_DATABASE_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_DATABASE_PORT ?? 5435),
  user: process.env.TEST_DATABASE_USER ?? 'notifications',
  password: process.env.TEST_DATABASE_PASSWORD ?? 'notifications',
  database: process.env.TEST_DATABASE_NAME ?? 'notifications_test',
};
export const brokers = (
  process.env.TEST_KAFKA_BROKERS ?? 'localhost:9094'
).split(',');
const redis = {
  host: process.env.TEST_REDIS_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_REDIS_PORT ?? 6379),
  password: process.env.TEST_REDIS_PASSWORD ?? 'dev-redis-password',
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
  return new DataSource(
    postgresOptions({
      host: db.host,
      port: db.port,
      username: db.user,
      password: db.password,
      database: db.database,
      poolMax: 2,
    }),
  );
}

/** Empties the throwaway database and applies all real migrations. */
export async function resetDatabase(): Promise<void> {
  // Refuse to wipe anything that is not clearly a test database.
  if (!db.database.endsWith('_test')) {
    throw new Error(`refusing to reset non-test database ${db.database}`);
  }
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

export interface TestTopics {
  payments: string;
  ledger: string;
  groupId: string;
}

/** Creates private topics (+ their DLQs) for one test file. */
export async function createTopics(): Promise<TestTopics> {
  const suffix = randomUUID().slice(0, 8);
  const topics: TestTopics = {
    payments: `test.payments.${suffix}`,
    ledger: `test.ledger.${suffix}`,
    groupId: `test-group-${suffix}`,
  };
  const kafka = new KafkaJS.Kafka({
    kafkaJS: { brokers, clientId: 'notif-test-admin' },
  });
  const admin = kafka.admin();
  await admin.connect();
  try {
    await admin.createTopics({
      topics: [topics.payments, topics.ledger].flatMap((t) => [
        { topic: t, numPartitions: 1 },
        { topic: `${t}.dlq`, numPartitions: 1 },
      ]),
    });
  } finally {
    await admin.disconnect();
  }
  return topics;
}

export interface TestAppOptions {
  topics?: TestTopics;
  /** Run the Kafka consumer in this instance (needs `topics`). */
  consumer?: boolean;
  /** Use Redis for live fan-out (otherwise in-process). */
  redis?: boolean;
  /** Skip the database reset (a second instance on the same database). */
  keepDatabase?: boolean;
  env?: Record<string, string>;
  issuer?: TestIssuer;
}

export interface TestApp {
  app: INestApplication;
  baseUrl: string;
  wsUrl: string;
  sql: DataSource;
  issuer: TestIssuer;
  tokenFor(userId: string, role?: string): string;
  close(): Promise<void>;
}

export async function createTestApp(
  options: TestAppOptions = {},
): Promise<TestApp> {
  const issuer = options.issuer ?? new TestIssuer();
  const dir = mkdtempSync(join(tmpdir(), 'notifications-keys-'));
  const keyFile = join(dir, 'access.pub');
  writeFileSync(
    keyFile,
    issuer.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    { mode: 0o600 },
  );
  if (!options.keepDatabase) await resetDatabase();

  const topics = options.topics;
  @Module({
    imports: [
      TypeOrmModule.forRoot(
        postgresOptions({
          host: db.host,
          port: db.port,
          username: db.user,
          password: db.password,
          database: db.database,
          poolMax: 10,
        }),
      ),
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        load: [
          () => ({
            ...validateEnv({
              DATABASE_HOST: db.host,
              DATABASE_USER: db.user,
              DATABASE_PASSWORD: db.password,
              DATABASE_NAME: db.database,
              JWT_ACCESS_PUBLIC_KEY_FILES: keyFile,
              CONSUMER_ENABLED: options.consumer ? 'true' : 'false',
              KAFKA_BROKERS: brokers.join(','),
              KAFKA_GROUP_ID: topics?.groupId ?? 'unused',
              KAFKA_PAYMENTS_TOPIC: topics?.payments ?? 'payments.events.v1',
              KAFKA_LEDGER_TOPIC: topics?.ledger ?? 'ledger.events.v1',
              CONSUMER_RETRY_MAX_DELAY_MS: '300',
              RETENTION_INTERVAL_MS: '0',
              WS_AUTH_TIMEOUT_MS: '1500',
              WS_ALLOWED_ORIGINS: 'https://app.example',
              WS_TOKEN_AUTH_ENABLED: 'true',
              ...(options.redis
                ? {
                    REDIS_HOST: redis.host,
                    REDIS_PORT: String(redis.port),
                    REDIS_PASSWORD: redis.password,
                  }
                : {}),
              ...options.env,
            }),
          }),
        ],
      }),
      AuthModule,
      ActivityModule,
      RealtimeModule,
      ConsumerModule,
      RetentionModule,
    ],
  })
  class TestAppModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [TestAppModule],
  }).compile();
  const app = moduleRef.createNestApplication({ logger: false });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.enableShutdownHooks();
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();
  const sql = testDataSource();
  await sql.initialize();
  return {
    app,
    baseUrl,
    wsUrl: baseUrl.replace('http', 'ws') + '/ws',
    sql,
    issuer,
    tokenFor: (userId, role = 'user') => issuer.sign({ sub: userId, role }),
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
}

export async function get(
  baseUrl: string,
  path: string,
  token?: string,
): Promise<ApiResponse> {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

/** Polls until `fn` returns a truthy value; fails after `ms`. */
export async function eventually<T>(
  fn: () => Promise<T | undefined | false>,
  ms = 25000,
  what = 'condition',
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

import { ConfigService } from '@nestjs/config';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { OutboxModule } from '../../src/outbox/outbox.module';
import { KafkaOutboxPublisher } from '../../src/outbox/kafka-outbox-publisher';
import { OutboxRelayStore } from '../../src/outbox/outbox-relay.store';
import { OutboxRelayWorker } from '../../src/outbox/outbox-relay.worker';
import { createTestApp, createWallet, registerUser, TestApp } from './helpers';

/**
 * Outbox relay against the real broker from docker-compose
 * (`docker compose up -d kafka`; host listener localhost:9094).
 * Topics are created per test run: the broker has auto-create disabled and
 * the shared `ledger.events.v1` must not receive test traffic.
 */
const brokers = (process.env.TEST_KAFKA_BROKERS ?? 'localhost:9094').split(',');

interface Received {
  key: string;
  headers: Record<string, string>;
  envelope: {
    eventId: string;
    type: string;
    schemaVersion: number;
    aggregateId: string;
    occurredAt: string;
    payload: Record<string, unknown>;
  };
}

describe('Outbox relay (integration, real Kafka)', () => {
  let t: TestApp;
  let ds: DataSource;
  const kafka = new KafkaJS.Kafka({
    kafkaJS: { brokers, clientId: 'ledger-outbox-test' },
  });
  const publishers: KafkaOutboxPublisher[] = [];

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.app.get(DataSource);
  });
  afterAll(async () => {
    await Promise.all(publishers.map((p) => p.close()));
    await t?.app.close();
  });
  beforeEach(async () => {
    await ds.query('DELETE FROM "outbox"');
  });

  async function newTopic(): Promise<string> {
    const topic = `test.outbox.${randomUUID()}`;
    const admin = kafka.admin();
    await admin.connect();
    try {
      // The broker can still be settling right after start-up: retry briefly.
      for (let attempt = 1; ; attempt++) {
        try {
          await admin.createTopics({
            topics: [{ topic, numPartitions: 3, replicationFactor: 1 }],
          });
          break;
        } catch (err) {
          if (attempt >= 5) throw err;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    } finally {
      await admin.disconnect();
    }
    return topic;
  }

  function relay(brokerList = brokers, publishTimeoutMs = 10_000) {
    const publisher = new KafkaOutboxPublisher({
      brokers: brokerList,
      clientId: 'ledger-outbox-test',
      publishTimeoutMs,
    });
    publishers.push(publisher);
    const config = {
      get: (k: string) => (k === 'OUTBOX_RELAY_BATCH_SIZE' ? 50 : undefined),
    } as unknown as ConfigService;
    return new OutboxRelayWorker(new OutboxRelayStore(ds), publisher, config);
  }

  /** Reads the topic from the start until `count` messages arrived. */
  async function consume(topic: string, count: number): Promise<Received[]> {
    const consumer = kafka.consumer({
      kafkaJS: { groupId: `test-${randomUUID()}`, fromBeginning: true },
    });
    const got: Received[] = [];
    await consumer.connect();
    await consumer.subscribe({ topic });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`got ${got.length}/${count} messages`)),
          20_000,
        );
        void consumer.run({
          eachMessage: async ({ message }) => {
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(message.headers ?? {})) {
              headers[k] = String(v);
            }
            got.push({
              key: String(message.key),
              headers,
              envelope: JSON.parse(String(message.value)),
            });
            if (got.length >= count) {
              clearTimeout(timer);
              resolve();
            }
          },
        });
      });
    } finally {
      await consumer.disconnect();
    }
    return got;
  }

  async function insertRow(topic: string, key: string, n: number) {
    const eventId = randomUUID();
    await ds.query(
      `INSERT INTO "outbox" ("event_id","topic","message_key","type","schema_version","payload","headers")
       VALUES ($1,$2,$3,'Test',1,$4,$5)`,
      [
        eventId,
        topic,
        key,
        JSON.stringify({ n }),
        JSON.stringify({ traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' }),
      ],
    );
    return eventId;
  }

  it('publishes a real deposit as an enveloped BalanceChanged, key = account id', async () => {
    const token = await registerUser(t.baseUrl);
    await createWallet(t.baseUrl, token, 42);
    const topic = await newTopic();
    // Isolate from the shared topic; payloads stay exactly as the ledger wrote them.
    await ds.query('UPDATE "outbox" SET "topic" = $1', [topic]);
    const rows: Array<{ event_id: string }> = await ds.query(
      'SELECT "event_id" FROM "outbox" ORDER BY "id"',
    );
    expect(rows.length).toBeGreaterThan(0);

    await relay().runOnce();
    const got = await consume(topic, rows.length);

    expect(got.map((m) => m.envelope.eventId)).toEqual(
      rows.map((r) => r.event_id),
    );
    const m = got[got.length - 1];
    expect(m.envelope.type).toBe('BalanceChanged');
    expect(m.envelope.schemaVersion).toBe(1);
    expect(m.key).toBe(m.envelope.payload.accountId);
    expect(m.envelope.aggregateId).toBe(m.key);
    expect(m.envelope.payload.postedMinor).toBe('4200');
    expect(typeof m.envelope.payload.availableMinor).toBe('string');
    expect(new Date(m.envelope.occurredAt).toISOString()).toBe(
      m.envelope.occurredAt,
    );
    expect(m.headers['event-id']).toBe(m.envelope.eventId);
    expect(m.headers['event-type']).toBe('BalanceChanged');
    expect(m.headers['schema-version']).toBe('1');
    const [{ c }] = await ds.query(
      'SELECT count(*) AS c FROM "outbox" WHERE "published_at" IS NULL',
    );
    expect(Number(c)).toBe(0);
  });

  it('delivers many messages of one key in order, with stored headers, none twice', async () => {
    const topic = await newTopic();
    const ids: string[] = [];
    for (let i = 0; i < 120; i++) ids.push(await insertRow(topic, 'acc-1', i));
    const other = await insertRow(topic, 'acc-2', 0);

    const worker = relay();
    await worker.runOnce();
    await worker.runOnce(); // second run must find nothing to send
    const got = await consume(topic, ids.length + 1);

    expect(got.filter((m) => m.key === 'acc-1').map((m) => m.envelope.eventId))
      .toEqual(ids); // one key -> one partition -> id order
    expect(got.filter((m) => m.key === 'acc-2')[0].envelope.eventId).toBe(other);
    expect(new Set(got.map((m) => m.envelope.eventId)).size).toBe(got.length);
    expect(got[0].headers.traceparent).toMatch(/^00-/);
  });

  it('survives an unreachable broker: rows stay, then publish once the broker is reachable', async () => {
    const topic = await newTopic();
    const ids = [await insertRow(topic, 'acc', 1), await insertRow(topic, 'acc', 2)];

    const started = Date.now();
    await expect(relay(['127.0.0.1:1'], 3_000).runOnce()).rejects.toBeDefined();
    expect(Date.now() - started).toBeLessThan(30_000); // bounded, not a hang
    const [{ c }] = await ds.query(
      'SELECT count(*) AS c FROM "outbox" WHERE "published_at" IS NULL',
    );
    expect(Number(c)).toBe(2);

    await relay().runOnce();
    const got = await consume(topic, 2);
    expect(got.map((m) => m.envelope.eventId)).toEqual(ids);
  });

  it('runs inside Nest on a timer: starts with Kafka configured, publishes, stops cleanly', async () => {
    const topic = await newTopic();
    const eventId = await insertRow(topic, 'acc', 1);
    process.env.OUTBOX_RELAY_INTERVAL_MS = '200';
    process.env.OUTBOX_RELAY_BATCH_SIZE = '10';
    process.env.KAFKA_BROKERS = brokers.join(',');
    process.env.KAFKA_CLIENT_ID = 'ledger-outbox-nest-test';
    // The relay runs on the app's own DataSource, as in production.
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        OutboxModule,
      ],
    })
      .useMocker((token) => (token === DataSource ? ds : undefined))
      .compile();
    const app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    try {
      const got = await consume(topic, 1);
      expect(got[0].envelope.eventId).toBe(eventId);
      // Marked published shortly after the ack.
      for (let i = 0; i < 50; i++) {
        const [{ c }] = await ds.query(
          'SELECT count(*) AS c FROM "outbox" WHERE "published_at" IS NULL',
        );
        if (Number(c) === 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const [{ c }] = await ds.query(
        'SELECT count(*) AS c FROM "outbox" WHERE "published_at" IS NULL',
      );
      expect(Number(c)).toBe(0);
    } finally {
      await app.close();
      delete process.env.OUTBOX_RELAY_INTERVAL_MS;
    }
  });
});

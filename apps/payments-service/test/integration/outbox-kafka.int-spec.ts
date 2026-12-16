import { ConfigModule, ConfigService } from '@nestjs/config';
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { KafkaOutboxPublisher } from '../../src/outbox/kafka-outbox-publisher';
import { OutboxModule } from '../../src/outbox/outbox.module';
import { OutboxRelayStore } from '../../src/outbox/outbox-relay.store';
import { OutboxRelayWorker } from '../../src/outbox/outbox-relay.worker';
import { TransferWorker } from '../../src/saga/transfer-worker';
import { FakeLedger } from './fake-ledger';
import { api, createTestApp, TestApp } from './helpers';

/**
 * Outbox relay against the real broker from docker-compose
 * (`docker compose up -d kafka`; host listener localhost:9094).
 * Topics are created per test run: the broker has auto-create disabled and
 * the shared `payments.events.v1` must not receive test traffic.
 */
const brokers = (process.env.TEST_KAFKA_BROKERS ?? 'localhost:9094').split(',');

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '33333333-3333-4333-8333-333333333333';
const BOB_ACCOUNT = '44444444-4444-4444-8444-444444444444';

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
  const ledger = new FakeLedger();
  let t: TestApp;
  let ds: DataSource;
  const kafka = new KafkaJS.Kafka({
    kafkaJS: { brokers, clientId: 'payments-outbox-test' },
  });
  const publishers: KafkaOutboxPublisher[] = [];

  beforeAll(async () => {
    await ledger.start();
    t = await createTestApp({ saga: { ledgerUrl: ledger.url } });
    ds = t.sql;
  });
  afterAll(async () => {
    await Promise.all(publishers.map((p) => p.close()));
    await t?.close();
    await ledger.stop();
  });
  beforeEach(async () => {
    await ds.query('TRUNCATE transfer_steps, transfers, outbox CASCADE');
    ledger.reset();
    ledger.addUser('bob@example.com', BOB_ACCOUNT, BOB);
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
      clientId: 'payments-outbox-test',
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
        JSON.stringify({
          traceparent:
            '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
        }),
      ],
    );
    return eventId;
  }

  const unpublished = async (): Promise<number> =>
    Number(
      (
        await ds.query(
          'SELECT count(*) AS c FROM "outbox" WHERE "published_at" IS NULL',
        )
      )[0].c,
    );

  async function completedTransfer(): Promise<string> {
    const res = await api(
      t.baseUrl,
      'POST',
      '/transfers',
      t.tokenFor(ALICE),
      {
        fromWalletId: randomUUID(),
        toWalletIdentifier: 'bob@example.com',
        amount: '10.00',
        currency: 'USD',
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(res.status).toBe(202);
    const worker = t.app.get(TransferWorker);
    for (let i = 0; i < 20; i++) {
      await worker.tick();
      const [{ state }] = await ds.query(
        'SELECT state FROM transfers WHERE id = $1',
        [res.body.id],
      );
      if (state === 'COMPLETED') return res.body.id as string;
    }
    throw new Error('saga did not complete');
  }

  it('publishes a real saga as enveloped transfer events, key = transfer id, in order', async () => {
    const id = await completedTransfer();
    const topic = await newTopic();
    // Isolate from the shared topic; payloads stay exactly as the saga wrote them.
    await ds.query('UPDATE "outbox" SET "topic" = $1', [topic]);
    const rows: Array<{ event_id: string }> = await ds.query(
      'SELECT "event_id" FROM "outbox" ORDER BY "id"',
    );
    expect(rows).toHaveLength(7);

    await relay().runOnce();
    const got = await consume(topic, rows.length);

    // One key -> one partition -> the consumer sees the saga's own order.
    expect(got.map((m) => m.envelope.eventId)).toEqual(
      rows.map((r) => r.event_id),
    );
    expect(got.every((m) => m.key === id)).toBe(true);
    expect(got[0].envelope.type).toBe('TransferCreated');
    const last = got[got.length - 1];
    expect(last.envelope.type).toBe('TransferCompleted');
    expect(last.envelope.aggregateId).toBe(id);
    expect(last.envelope.schemaVersion).toBe(1);
    expect(last.envelope.payload.amount).toBe('10.00');
    expect(new Date(last.envelope.occurredAt).toISOString()).toBe(
      last.envelope.occurredAt,
    );
    expect(last.headers['event-id']).toBe(last.envelope.eventId);
    expect(last.headers['event-type']).toBe('TransferCompleted');
    expect(last.headers['schema-version']).toBe('1');
    expect(last.headers['correlation-id']).toBeDefined();
    expect(await unpublished()).toBe(0);
  });

  it('delivers many messages of one key in order, with stored headers, none twice', async () => {
    const topic = await newTopic();
    const ids: string[] = [];
    for (let i = 0; i < 120; i++) ids.push(await insertRow(topic, 'tr-1', i));
    const other = await insertRow(topic, 'tr-2', 0);

    const worker = relay();
    await worker.runOnce();
    await worker.runOnce(); // second run must find nothing to send
    const got = await consume(topic, ids.length + 1);

    expect(
      got.filter((m) => m.key === 'tr-1').map((m) => m.envelope.eventId),
    ).toEqual(ids);
    expect(got.filter((m) => m.key === 'tr-2')[0].envelope.eventId).toBe(other);
    expect(new Set(got.map((m) => m.envelope.eventId)).size).toBe(got.length);
    expect(got[0].headers.traceparent).toMatch(/^00-/);
  });

  it('survives an unreachable broker: rows stay, then publish once the broker is reachable', async () => {
    const topic = await newTopic();
    const ids = [
      await insertRow(topic, 'tr', 1),
      await insertRow(topic, 'tr', 2),
    ];

    const started = Date.now();
    await expect(relay(['127.0.0.1:1'], 3_000).runOnce()).rejects.toBeDefined();
    expect(Date.now() - started).toBeLessThan(30_000); // bounded, not a hang
    expect(await unpublished()).toBe(2);

    await relay().runOnce();
    const got = await consume(topic, 2);
    expect(got.map((m) => m.envelope.eventId)).toEqual(ids);
  });

  it('runs inside Nest on a timer: starts with Kafka configured, publishes, stops cleanly', async () => {
    const topic = await newTopic();
    const eventId = await insertRow(topic, 'tr', 1);
    const saved = { ...process.env };
    process.env.OUTBOX_RELAY_INTERVAL_MS = '200';
    process.env.OUTBOX_RELAY_BATCH_SIZE = '10';
    process.env.KAFKA_BROKERS = brokers.join(',');
    process.env.KAFKA_CLIENT_ID = 'payments-outbox-nest-test';
    // The relay runs on a DataSource of the app, as in production.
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
      for (let i = 0; i < 50 && (await unpublished()) > 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await unpublished()).toBe(0);
    } finally {
      await app.close();
      process.env = saved;
    }
  });
});

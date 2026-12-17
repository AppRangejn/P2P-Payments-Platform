import { KafkaJS } from '@confluentinc/kafka-javascript';
import { randomUUID } from 'crypto';
import { ActivityRepository } from '../../src/activity/activity.repository';
import {
  TestApp,
  TestTopics,
  brokers,
  createTestApp,
  createTopics,
  eventually,
} from './helpers';
import { TestProducer, statusPayload } from './producer';
import { USER_A, USER_B, USER_C } from '../support/tokens';

/**
 * Kafka consumer against the real broker, Postgres and the real migrations
 * (`docker compose up -d kafka notifications-db`).
 */
describe('Kafka consumer (integration)', () => {
  const producer = new TestProducer();
  let topics: TestTopics;
  let t: TestApp;

  const rows = async (where = 'TRUE', params: unknown[] = []) =>
    t.sql.query(
      `SELECT * FROM activity_items WHERE ${where} ORDER BY id`,
      params,
    );
  const processed = async () => t.sql.query('SELECT * FROM processed_events');

  beforeAll(async () => {
    topics = await createTopics();
    await producer.connect();
    t = await createTestApp({ topics, consumer: true });
  }, 60000);
  afterAll(async () => {
    await producer.disconnect();
    await t?.close();
  });
  beforeEach(async () => {
    await t.sql.query('TRUNCATE activity_items, processed_events');
  });

  const created = (transferId: string, ownerId = USER_A) =>
    producer.envelope('TransferCreated', transferId, {
      transferId,
      ownerId,
      fromWalletId: randomUUID(),
      amount: '10.00',
      currency: 'USD',
      toCurrency: 'EUR',
    });

  it('stores a feed row for TransferCreated, dedupe id included', async () => {
    const transferId = randomUUID();
    const env = created(transferId);
    await producer.send(topics.payments, transferId, env);
    const [row] = await eventually(
      async () => {
        const r = await rows('transfer_id = $1', [transferId]);
        return r.length > 0 && r;
      },
      30000,
      'feed row',
    );
    expect(row).toMatchObject({
      user_id: USER_A,
      type: 'transfer.created',
      payload: { amount: '10.00', currency: 'USD', toCurrency: 'EUR' },
    });
    expect(
      (await processed()).map((p: { event_id: string }) => p.event_id),
    ).toEqual([env.eventId]);
  });

  it('Split Bill events: requested for each participant, overdue to both sides, deduped', async () => {
    const billId = randomUUID();
    const shareB = randomUUID();
    const shareC = randomUUID();
    await producer.send(
      topics.payments,
      billId,
      producer.envelope('SplitBillCreated', billId, {
        billId,
        initiatorId: USER_A,
        currency: 'USD',
        total: '20.00',
        dueAt: null,
        shares: [
          { shareId: shareB, userId: USER_B, amount: '10.00' },
          { shareId: shareC, userId: USER_C, amount: '10.00' },
        ],
      }),
    );
    const overdue = producer.envelope('SplitShareOverdue', billId, {
      billId,
      shareId: shareB,
      initiatorId: USER_A,
      participantUserId: USER_B,
      amount: '10.00',
      currency: 'USD',
      dueAt: '2026-12-17T09:00:00.000Z',
      reminderNumber: 1,
    });
    await producer.send(topics.payments, billId, overdue);
    // a redelivered duplicate must not add rows
    await producer.send(topics.payments, billId, overdue);
    const found = await eventually(
      async () => {
        const r = await rows('bill_id = $1', [billId]);
        return r.length >= 4 && r;
      },
      30000,
      'split rows',
    );
    await new Promise((r) => setTimeout(r, 500));
    const all = await rows('bill_id = $1', [billId]);
    expect(found.length).toBe(4);
    expect(
      all
        .map((r: { user_id: string; type: string }) => `${r.user_id}:${r.type}`)
        .sort(),
    ).toEqual(
      [
        `${USER_B}:split.requested`,
        `${USER_C}:split.requested`,
        `${USER_B}:split.overdue`,
        `${USER_A}:split.overdue`,
      ].sort(),
    );
    expect(
      all.every((r: { transfer_id: string | null }) => r.transfer_id === null),
    ).toBe(true);
  });

  it('TransferCompleted gives the owner "completed" and the recipient "received" in their currency', async () => {
    const transferId = randomUUID();
    await producer.send(
      topics.payments,
      transferId,
      producer.envelope(
        'TransferCompleted',
        transferId,
        statusPayload({
          transferId,
          ownerId: USER_A,
          recipientUserId: USER_B,
          credit: { amount: '9.20', currency: 'EUR' },
        }),
      ),
    );
    const found = await eventually(
      async () => {
        const r = await rows('transfer_id = $1', [transferId]);
        return r.length === 2 && r;
      },
      30000,
      'two feed rows',
    );
    expect(
      found.map((r: { user_id: string; type: string }) => [r.user_id, r.type]),
    ).toEqual([
      [USER_A, 'transfer.completed'],
      [USER_B, 'transfer.received'],
    ]);
    expect(found[1].payload).toEqual({ amount: '9.20', currency: 'EUR' });
  });

  it('the SAME event delivered many times (sequential and parallel) has exactly one effect', async () => {
    const transferId = randomUUID();
    const env = created(transferId);
    // Sequential redelivery + a burst of identical messages.
    await producer.send(topics.payments, transferId, env);
    await Promise.all(
      Array.from({ length: 8 }, () =>
        producer.send(topics.payments, transferId, env),
      ),
    );
    // A different event after them proves the earlier ones were consumed.
    const marker = randomUUID();
    await producer.send(topics.payments, marker, created(marker, USER_C));
    await eventually(
      async () => (await rows('transfer_id = $1', [marker])).length === 1,
      30000,
      'marker',
    );
    expect(await rows('transfer_id = $1', [transferId])).toHaveLength(1);
    expect(await processed()).toHaveLength(2);
  });

  it('live-only events (status, balance) store nothing and need no dedupe row', async () => {
    const transferId = randomUUID();
    await producer.send(
      topics.payments,
      transferId,
      producer.envelope(
        'TransferStatusChanged',
        transferId,
        statusPayload({ transferId, ownerId: USER_A, state: 'HELD' }, false),
      ),
    );
    await producer.send(
      topics.ledger,
      randomUUID(),
      producer.envelope('BalanceChanged', randomUUID(), {
        accountId: randomUUID(),
        ownerId: USER_A,
        currency: 'USD',
        postedMinor: '1000',
        heldMinor: '0',
        availableMinor: '1000',
        streamVersion: 3,
        causes: [],
      }),
    );
    const marker = randomUUID();
    await producer.send(topics.payments, marker, created(marker));
    await eventually(
      async () => (await rows('transfer_id = $1', [marker])).length === 1,
      30000,
      'marker',
    );
    expect(await rows()).toHaveLength(1);
    expect(await processed()).toHaveLength(1);
  });

  describe('poison messages', () => {
    const readDlq = async (topic: string, count: number) => {
      const kafka = new KafkaJS.Kafka({
        kafkaJS: { brokers, clientId: 'notif-test-dlq-reader' },
      });
      const consumer = kafka.consumer({
        kafkaJS: { groupId: `dlq-reader-${randomUUID()}`, fromBeginning: true },
      });
      const got: Array<{ value: string; headers: Record<string, string> }> = [];
      await consumer.connect();
      await consumer.subscribe({ topics: [`${topic}.dlq`] });
      await consumer.run({
        eachMessage: async ({ message }) => {
          got.push({
            value: message.value?.toString('utf8') ?? '',
            headers: Object.fromEntries(
              Object.entries(message.headers ?? {}).map(([k, v]) => [
                k,
                String(v),
              ]),
            ),
          });
        },
      });
      try {
        await eventually(
          async () => got.length >= count && got,
          30000,
          'DLQ messages',
        );
      } finally {
        await consumer.disconnect();
      }
      return got;
    };

    it('invalid JSON, a bad payload and an unsupported schema go to the DLQ; the partition keeps flowing', async () => {
      const bad1 = 'this is not json';
      const transferId = randomUUID();
      const bad2 = created(transferId);
      (bad2.payload as Record<string, unknown>).amount = 'ten dollars';
      const bad3 = created(randomUUID(), USER_B);
      bad3.schemaVersion = 7;
      await producer.send(topics.payments, 'k1', bad1);
      await producer.send(topics.payments, transferId, bad2);
      await producer.send(topics.payments, 'k3', bad3);
      // A good event AFTER the poison ones must still be processed.
      const good = randomUUID();
      await producer.send(topics.payments, good, created(good, USER_C));
      await eventually(
        async () => (await rows('transfer_id = $1', [good])).length === 1,
        40000,
        'good event after poison',
      );

      const dlq = await readDlq(topics.payments, 3);
      const reasons = dlq.map((m) => m.headers['dlq-reason']).sort();
      expect(reasons).toEqual([
        'invalid_json',
        'invalid_payload',
        'unsupported_schema_version',
      ]);
      expect(
        dlq.find((m) => m.headers['dlq-reason'] === 'invalid_json')?.value,
      ).toBe(bad1);
      expect(dlq[0].headers['dlq-source-topic']).toBe(topics.payments);
      // Nothing from the poison messages was stored.
      expect(await rows('transfer_id = $1', [transferId])).toHaveLength(0);
      expect(await processed()).toHaveLength(1);
    }, 90000);

    it('unknown event types are ignored (acked), not sent to the DLQ', async () => {
      const id = randomUUID();
      await producer.send(
        topics.payments,
        id,
        producer.envelope('SplitCreated', id, { x: 1 }),
      );
      const marker = randomUUID();
      await producer.send(topics.payments, marker, created(marker));
      await eventually(
        async () => (await rows('transfer_id = $1', [marker])).length === 1,
        30000,
        'marker',
      );
      expect(await processed()).toHaveLength(1);
    });
  });

  it('a transient database failure is retried on the same message: no loss, one effect', async () => {
    const repo = t.app.get(ActivityRepository);
    const original = repo.applyEvent.bind(repo);
    let failures = 0;
    const spy = jest
      .spyOn(repo, 'applyEvent')
      .mockImplementation(async (...args) => {
        if (failures < 3) {
          failures++;
          throw new Error('connection terminated');
        }
        return original(...args);
      });
    try {
      const transferId = randomUUID();
      await producer.send(topics.payments, transferId, created(transferId));
      await eventually(
        async () => (await rows('transfer_id = $1', [transferId])).length === 1,
        40000,
        'retried event',
      );
      expect(failures).toBe(3);
      expect(await processed()).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  }, 60000);

  it('after a restart the same group does not reprocess committed messages', async () => {
    const transferId = randomUUID();
    await producer.send(topics.payments, transferId, created(transferId));
    await eventually(
      async () => (await rows('transfer_id = $1', [transferId])).length === 1,
      30000,
      'event',
    );
    await t.close();
    t = await createTestApp({ topics, consumer: true, keepDatabase: true });
    const marker = randomUUID();
    await producer.send(topics.payments, marker, created(marker, USER_C));
    await eventually(
      async () => (await rows('transfer_id = $1', [marker])).length === 1,
      40000,
      'marker after restart',
    );
    expect(await rows('transfer_id = $1', [transferId])).toHaveLength(1);
  }, 90000);
});

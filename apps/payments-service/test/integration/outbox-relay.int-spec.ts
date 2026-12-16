import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { OutboundMessage } from '../../src/outbox/outbox-envelope';
import { OutboxPublisher } from '../../src/outbox/outbox-publisher';
import { OutboxRelayStore } from '../../src/outbox/outbox-relay.store';
import { OutboxRelayWorker } from '../../src/outbox/outbox-relay.worker';
import { TransferWorker } from '../../src/saga/transfer-worker';
import { FakeLedger } from './fake-ledger';
import { api, createTestApp, TestApp } from './helpers';

/**
 * Outbox relay SQL semantics (single-relay lock, ordering, rollback) against
 * real Postgres with a fake broker, plus the events the real saga writes.
 * The real Kafka path is outbox-kafka.int-spec.ts.
 */
class FakePublisher implements OutboxPublisher {
  delivered: OutboundMessage[] = [];
  failNext = 0;
  gate?: Promise<void>;
  entered?: () => void;

  async publish(messages: OutboundMessage[]): Promise<void> {
    this.entered?.();
    if (this.gate) await this.gate;
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('broker down');
    }
    this.delivered.push(...messages);
  }
  async close(): Promise<void> {}

  ids(): string[] {
    return this.delivered.map((m) => m.headers['event-id']);
  }
}

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '33333333-3333-4333-8333-333333333333';
const BOB_ACCOUNT = '44444444-4444-4444-8444-444444444444';

describe('Outbox relay (integration, fake broker)', () => {
  const ledger = new FakeLedger();
  let t: TestApp;
  let ds: DataSource;
  const topic = 'test.relay';

  beforeAll(async () => {
    await ledger.start();
    t = await createTestApp({ saga: { ledgerUrl: ledger.url } });
    ds = t.sql;
  });
  afterAll(async () => {
    await t?.close();
    await ledger.stop();
  });
  beforeEach(async () => {
    await ds.query('TRUNCATE transfer_steps, transfers, outbox CASCADE');
    ledger.reset();
    ledger.addUser('bob@example.com', BOB_ACCOUNT, BOB);
  });

  function relay(publisher: OutboxPublisher, batchSize = 200) {
    const config = {
      get: (k: string) =>
        k === 'OUTBOX_RELAY_BATCH_SIZE' ? batchSize : undefined,
    } as unknown as ConfigService;
    return new OutboxRelayWorker(new OutboxRelayStore(ds), publisher, config);
  }

  async function insertRow(key: string, n = 0, runner = ds): Promise<string> {
    const eventId = randomUUID();
    await runner.query(
      `INSERT INTO "outbox" ("event_id","topic","message_key","type","schema_version","payload")
       VALUES ($1,$2,$3,'Test',1,$4)`,
      [eventId, topic, key, JSON.stringify({ n })],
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

  async function runTransfer(): Promise<string> {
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

  it('publishes the whole saga history of a transfer in order, key = transfer id, once', async () => {
    const id = await runTransfer();
    const pub = new FakePublisher();
    const worker = relay(pub);

    const run = await worker.runOnce();
    expect(run.published).toBe(7);
    const events = pub.delivered.map((m) => JSON.parse(m.value));
    expect(events.map((e) => e.type)).toEqual([
      'TransferCreated',
      'TransferStatusChanged',
      'TransferStatusChanged',
      'TransferStatusChanged',
      'TransferStatusChanged',
      'TransferStatusChanged',
      'TransferCompleted',
    ]);
    for (const m of pub.delivered) {
      expect(m.topic).toBe('payments.events.v1');
      expect(m.key).toBe(id);
    }
    const last = events[events.length - 1];
    expect(last.aggregateId).toBe(id);
    expect(last.schemaVersion).toBe(1);
    expect(last.payload.state).toBe('COMPLETED');
    expect(last.payload.amount).toBe('10.00'); // decimal string, never a float
    expect(JSON.stringify(last)).not.toContain('bob@example.com'); // no PII on the bus
    expect(await unpublished()).toBe(0);

    const before = pub.delivered.length;
    expect((await worker.runOnce()).published).toBe(0);
    expect(pub.delivered).toHaveLength(before); // no re-send once marked
  });

  it('keeps rows unpublished when the broker fails and resends each once after', async () => {
    const ids = [await insertRow('a', 1), await insertRow('a', 2)];
    const pub = new FakePublisher();
    pub.failNext = 1;
    const worker = relay(pub);

    await expect(worker.runOnce()).rejects.toThrow('broker down');
    expect(await unpublished()).toBe(2);
    expect(pub.delivered).toHaveLength(0);

    await worker.runOnce();
    expect(pub.ids()).toEqual(ids);
    expect(await unpublished()).toBe(0);
  });

  it('delivers one key in id order across batches', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push(await insertRow('t', i));
    const pub = new FakePublisher();
    await relay(pub, 7).runOnce();
    expect(pub.ids()).toEqual(ids);
  });

  it('still publishes a lower id that commits after a higher one', async () => {
    const slow = ds.createQueryRunner();
    await slow.connect();
    await slow.startTransaction();
    const slowId = await insertRow('a', 1, slow as unknown as DataSource); // lower id, uncommitted
    const fastId = await insertRow('b', 2); // higher id, committed first
    const pub = new FakePublisher();
    const worker = relay(pub);

    await worker.runOnce();
    expect(pub.ids()).toEqual([fastId]); // uncommitted row is invisible

    await slow.commitTransaction();
    await slow.release();
    await worker.runOnce();
    expect(pub.ids()).toEqual([fastId, slowId]);
    expect(await unpublished()).toBe(0);
  });

  it('runs one active relay: a second instance backs off, nothing is delivered twice', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push(await insertRow('t', i));

    const first = new FakePublisher();
    let release!: () => void;
    first.gate = new Promise((r) => (release = r));
    const inside = new Promise<void>((r) => (first.entered = r));
    const firstRun = relay(first, 4).runOnce();
    await inside; // first relay holds the lock and is mid-publish

    const second = new FakePublisher();
    const secondRun = await relay(second, 4).runOnce();
    expect(secondRun).toEqual({ published: 0, batches: 0, lockHeld: false });
    expect(second.delivered).toHaveLength(0);

    release();
    await firstRun;
    expect(first.ids()).toEqual(ids);
    expect(await unpublished()).toBe(0);
  });

  it('releases the lock when a run fails so another instance can take over', async () => {
    const ids = [await insertRow('t', 1)];
    const broken = new FakePublisher();
    broken.failNext = 1;
    await expect(relay(broken).runOnce()).rejects.toThrow();

    const healthy = new FakePublisher();
    const run = await relay(healthy).runOnce();
    expect(run.lockHeld).toBe(true);
    expect(healthy.ids()).toEqual(ids);
  });

  it('a Kafka outage does not block the saga: transfers complete, events wait in the outbox', async () => {
    const id = await runTransfer(); // relay never ran, broker "down"
    expect(await unpublished()).toBe(7);
    const [{ state }] = await ds.query(
      'SELECT state FROM transfers WHERE id = $1',
      [id],
    );
    expect(state).toBe('COMPLETED');
  });
});

import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { OutboundMessage } from '../../src/outbox/outbox-envelope';
import { OutboxPublisher } from '../../src/outbox/outbox-publisher';
import { OutboxRelayStore } from '../../src/outbox/outbox-relay.store';
import { OutboxRelayWorker } from '../../src/outbox/outbox-relay.worker';
import {
  api,
  createTestApp,
  createWallet,
  registerUser,
  TestApp,
} from './helpers';

/**
 * Outbox relay SQL semantics (lock, ordering, rollback) against real
 * Postgres with a fake broker. The real Kafka path is outbox-kafka.int-spec.ts.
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

describe('Outbox relay (integration, fake broker)', () => {
  let t: TestApp;
  let ds: DataSource;
  const topic = 'test.relay';

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.app.get(DataSource);
  });
  afterAll(async () => {
    await t?.app.close();
  });
  beforeEach(async () => {
    await ds.query('DELETE FROM "outbox"');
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

  it('publishes the BalanceChanged written by a real deposit, once', async () => {
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token, 25);
    const pub = new FakePublisher();
    const worker = relay(pub);

    const run = await worker.runOnce();
    expect(run.published).toBeGreaterThan(0);
    const last = JSON.parse(pub.delivered[pub.delivered.length - 1].value);
    expect(last.type).toBe('BalanceChanged');
    expect(last.schemaVersion).toBe(1);
    expect(last.aggregateId).toBe(last.payload.accountId);
    expect(last.payload.postedMinor).toBe('2500'); // string minor units
    expect(last.payload.currency).toBe('USD');
    expect(pub.delivered[pub.delivered.length - 1].topic).toBe(
      'ledger.events.v1',
    );
    expect(pub.delivered[pub.delivered.length - 1].key).toBe(
      last.payload.accountId,
    );
    expect(walletId).toBeDefined();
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
    for (let i = 0; i < 25; i++) ids.push(await insertRow('acc', i));
    const pub = new FakePublisher();
    await relay(pub, 7).runOnce();
    expect(pub.ids()).toEqual(ids);
  });

  it('still publishes a lower id that commits after a higher one', async () => {
    const slow = await ds.createQueryRunner();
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
    for (let i = 0; i < 10; i++) ids.push(await insertRow('acc', i));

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
    const ids = [await insertRow('acc', 1)];
    const broken = new FakePublisher();
    broken.failNext = 1;
    await expect(relay(broken).runOnce()).rejects.toThrow();

    const healthy = new FakePublisher();
    const run = await relay(healthy).runOnce();
    expect(run.lockHeld).toBe(true);
    expect(healthy.ids()).toEqual(ids);
  });

  it('orders one account\'s BalanceChanged by stream version under concurrent writes', async () => {
    // Pins the ordering claim of the relay: the outbox insert happens under the
    // account lock, so id order == commit order == version order per key.
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token, 10);
    await Promise.all(
      Array.from({ length: 12 }, () =>
        api(t.baseUrl, 'POST', `/wallets/${walletId}/deposit`, token, {
          amount: '1',
        }),
      ),
    );
    const pub = new FakePublisher();
    await relay(pub, 5).runOnce();

    const byKey = new Map<string, number[]>();
    for (const m of pub.delivered) {
      const p = JSON.parse(m.value).payload;
      byKey.set(m.key, [...(byKey.get(m.key) ?? []), p.streamVersion]);
    }
    expect(byKey.size).toBeGreaterThan(0);
    for (const versions of byKey.values()) {
      expect(versions).toEqual([...versions].sort((a, b) => a - b));
    }
    const wallet = [...byKey.values()].find((v) => v.length >= 13);
    expect(wallet).toBeDefined(); // the funded wallet saw every deposit
  });
});

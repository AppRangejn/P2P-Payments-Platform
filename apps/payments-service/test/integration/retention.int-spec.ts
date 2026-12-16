import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { RetentionWorker } from '../../src/retention/retention.worker';
import { api, createTestApp, TestApp } from './helpers';

/** Retention SQL against real Postgres: what is deleted, and what never is. */
describe('Outbox retention (integration)', () => {
  let t: TestApp;
  let ds: DataSource;
  const NOW = new Date();
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.sql;
  });
  afterAll(() => t.close());
  beforeEach(async () => {
    await ds.query('TRUNCATE transfer_steps, transfers, outbox CASCADE');
  });

  const worker = (batchSize = 1000, outboxHours = 6) => {
    const values: Record<string, number> = {
      RETENTION_BATCH_SIZE: batchSize,
      OUTBOX_RETENTION_HOURS: outboxHours,
    };
    return new RetentionWorker(ds, {
      get: (k: string) => values[k],
    } as unknown as ConfigService);
  };

  async function addOutbox(
    publishedAt: Date | null,
    createdAt: Date = hoursAgo(100),
  ): Promise<string> {
    const eventId = randomUUID();
    await ds.query(
      `INSERT INTO "outbox"
         ("event_id","topic","message_key","type","schema_version","payload","created_at","published_at")
       VALUES ($1,'t','k','Test',1,'{}',$2,$3)`,
      [eventId, createdAt, publishedAt],
    );
    return eventId;
  }
  const outboxIds = async (): Promise<string[]> =>
    (await ds.query('SELECT "event_id" AS id FROM "outbox"')).map(
      (r: { id: string }) => r.id,
    );

  it('deletes only published rows older than the window', async () => {
    const oldPublished = await addOutbox(hoursAgo(7));
    const freshPublished = await addOutbox(hoursAgo(5));
    // Unpublished rows are kept however old: they are still owed to Kafka.
    const oldUnpublished = await addOutbox(null, hoursAgo(1000));
    expect((await worker().runOnce(NOW)).outboxRows).toBe(1);
    const left = await outboxIds();
    expect(left.sort()).toEqual([freshPublished, oldUnpublished].sort());
    expect(left).not.toContain(oldPublished);
  });

  it('works through more rows than one batch', async () => {
    for (let i = 0; i < 7; i++) await addOutbox(hoursAgo(100));
    await addOutbox(hoursAgo(1));
    expect((await worker(3).runOnce(NOW)).outboxRows).toBe(7);
    expect(await outboxIds()).toHaveLength(1);
  });

  it('concurrent runs delete every row exactly once', async () => {
    for (let i = 0; i < 20; i++) await addOutbox(hoursAgo(100));
    const [a, b] = await Promise.all([
      worker(4).runOnce(NOW),
      worker(4).runOnce(NOW),
    ]);
    expect(a.outboxRows + b.outboxRows).toBe(20);
    expect(await outboxIds()).toHaveLength(0);
  });

  it('never touches transfers: an idempotency key still replays after a purge', async () => {
    const token = t.tokenFor(randomUUID());
    const req = {
      fromWalletId: randomUUID(),
      toWalletIdentifier: 'bob@example.com',
      amount: '1.00',
      currency: 'USD',
    };
    const send = () =>
      api(t.baseUrl, 'POST', '/transfers', token, req, {
        'Idempotency-Key': 'keep-me',
      });
    const first = await send();
    expect(first.status).toBe(202);
    // Mark its event published long ago, then purge far in the future.
    await ds.query(
      `UPDATE outbox SET published_at = now() - interval '1000 hours'`,
    );
    const purged = await worker(1000, 1).runOnce(
      new Date(NOW.getTime() + 86_400_000),
    );
    expect(purged.outboxRows).toBe(1);
    const replay = await send();
    expect(replay.status).toBe(202);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(replay.body.id).toBe(first.body.id);
    expect(
      Number((await ds.query('SELECT count(*)::int AS n FROM transfers'))[0].n),
    ).toBe(1);
    // And the outbox did not get a second event for the replay.
    expect(await outboxIds()).toHaveLength(0);
  });

  it('the partial index exists (migration applied)', async () => {
    const rows = await ds.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'ix_outbox_published'`,
    );
    expect(rows).toHaveLength(1);
  });
});

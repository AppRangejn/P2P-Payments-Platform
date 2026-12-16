import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { RetentionWorker } from '../../src/retention/retention.worker';
import {
  api,
  createTestApp,
  createWallet,
  registerUser,
  TestApp,
} from './helpers';

/** Retention SQL against real Postgres: what is deleted, and what never is. */
describe('Retention job (integration)', () => {
  let t: TestApp;
  let ds: DataSource;
  const NOW = new Date();
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.app.get(DataSource);
  });
  afterAll(async () => {
    await t?.app.close();
  });
  beforeEach(async () => {
    await ds.query('DELETE FROM "outbox"');
    await ds.query('DELETE FROM "processed_commands"');
  });

  function worker(batchSize = 1000, idemHours = 48, outboxHours = 6) {
    const values: Record<string, number> = {
      RETENTION_BATCH_SIZE: batchSize,
      IDEMPOTENCY_RETENTION_HOURS: idemHours,
      OUTBOX_RETENTION_HOURS: outboxHours,
    };
    const config = {
      get: (k: string) => values[k],
    } as unknown as ConfigService;
    return new RetentionWorker(ds, config);
  }

  async function addKey(createdAt: Date, key = randomUUID()): Promise<string> {
    await ds.query(
      `INSERT INTO "processed_commands"
         ("scope","idempotency_key","request_hash","response_status","response_body","created_at")
       VALUES ('user:x',$1,'h',200,'{}',$2)`,
      [key, createdAt],
    );
    return key;
  }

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

  const keys = async (): Promise<string[]> =>
    (
      await ds.query('SELECT "idempotency_key" AS k FROM "processed_commands"')
    ).map((r: { k: string }) => r.k);
  const outboxIds = async (): Promise<string[]> =>
    (await ds.query('SELECT "event_id" AS id FROM "outbox"')).map(
      (r: { id: string }) => r.id,
    );

  it('deletes only idempotency keys older than the window', async () => {
    const old = await addKey(hoursAgo(49));
    const fresh = await addKey(hoursAgo(47));
    const result = await worker().runOnce(NOW);
    expect(result.idempotencyKeys).toBe(1);
    const left = await keys();
    expect(left).toEqual([fresh]);
    expect(left).not.toContain(old);
  });

  it('deletes only published outbox rows older than the window', async () => {
    const oldPublished = await addOutbox(hoursAgo(7));
    const freshPublished = await addOutbox(hoursAgo(5));
    // Unpublished rows are kept however old: they are still owed to Kafka.
    const oldUnpublished = await addOutbox(null, hoursAgo(1000));
    const result = await worker().runOnce(NOW);
    expect(result.outboxRows).toBe(1);
    const left = await outboxIds();
    expect(left.sort()).toEqual([freshPublished, oldUnpublished].sort());
    expect(left).not.toContain(oldPublished);
  });

  it('works through more rows than one batch', async () => {
    for (let i = 0; i < 7; i++) await addKey(hoursAgo(100));
    await addKey(hoursAgo(1));
    const result = await worker(3).runOnce(NOW);
    expect(result.idempotencyKeys).toBe(7);
    expect(await keys()).toHaveLength(1);
  });

  it('concurrent runs delete every row exactly once', async () => {
    for (let i = 0; i < 20; i++) await addKey(hoursAgo(100));
    const [a, b] = await Promise.all([
      worker(4).runOnce(NOW),
      worker(4).runOnce(NOW),
    ]);
    expect(a.idempotencyKeys + b.idempotencyKeys).toBe(20);
    expect(await keys()).toHaveLength(0);
  });

  it('does not touch the event store, postings or projections', async () => {
    const token = await registerUser(t.baseUrl);
    await createWallet(t.baseUrl, token, 50);
    const count = async () =>
      (
        await ds.query(
          `SELECT (SELECT count(*) FROM events)::int AS e,
                  (SELECT count(*) FROM postings)::int AS p`,
        )
      )[0];
    const before = await count();
    // A window of 0 h is below the env floor, but proves the worker never
    // looks at the event tables whatever the cutoff.
    await worker(1000, 0, 0).runOnce(new Date(NOW.getTime() + 86_400_000));
    expect(await count()).toEqual(before);
  });

  it('after a key is purged its retry executes again; before that it replays', async () => {
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token, 10);
    const deposit = () =>
      api(
        t.baseUrl,
        'POST',
        `/wallets/${walletId}/deposit`,
        token,
        { amount: '5' },
        { 'Idempotency-Key': 'retention-key-1' },
      );
    const first = await deposit();
    expect(first.status).toBe(201);
    // Inside the window: replay, no second effect.
    await worker().runOnce(NOW);
    const replay = await deposit();
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(
      (await api(t.baseUrl, 'GET', `/wallets/${walletId}`, token)).body.balance,
    ).toBe('15.00');
    // Past the window the key is gone (documented trade-off): new execution.
    const purged = await worker().runOnce(
      new Date(NOW.getTime() + 49 * 3_600_000),
    );
    expect(purged.idempotencyKeys).toBeGreaterThanOrEqual(1);
    const again = await deposit();
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBeNull();
    expect(
      (await api(t.baseUrl, 'GET', `/wallets/${walletId}`, token)).body.balance,
    ).toBe('20.00');
  });
});

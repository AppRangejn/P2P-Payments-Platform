import { RetentionWorker } from '../../src/retention/retention.worker';
import { TestApp, createTestApp } from './helpers';

describe('Retention (integration)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ env: { RETENTION_BATCH_SIZE: '2' } });
  }, 60000);
  afterAll(async () => {
    await t?.close();
  });

  it('deletes only dedupe ids older than the window, in batches; the feed is untouched', async () => {
    const uuid = (n: number) =>
      `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    // Five ids older than 14 days, two fresh ones, plus one feed row.
    for (let i = 1; i <= 5; i++) {
      await t.sql.query(
        `INSERT INTO processed_events (event_id, topic, processed_at) VALUES ($1, 't', now() - interval '20 days')`,
        [uuid(i)],
      );
    }
    for (let i = 6; i <= 7; i++) {
      await t.sql.query(
        `INSERT INTO processed_events (event_id, topic) VALUES ($1, 't')`,
        [uuid(i)],
      );
    }
    await t.sql.query(
      `INSERT INTO activity_items (user_id, type, transfer_id, event_id, payload, occurred_at)
       VALUES ($1, 'transfer.created', $1, $2, '{}', now() - interval '60 days')`,
      [uuid(100), uuid(1)],
    );

    const removed = await t.app.get(RetentionWorker).runOnce();
    expect(removed).toBe(5);
    const left = await t.sql.query(
      'SELECT event_id FROM processed_events ORDER BY event_id',
    );
    expect(left.map((r: { event_id: string }) => r.event_id)).toEqual([
      uuid(6),
      uuid(7),
    ]);
    expect(await t.sql.query('SELECT 1 FROM activity_items')).toHaveLength(1);
  });
});

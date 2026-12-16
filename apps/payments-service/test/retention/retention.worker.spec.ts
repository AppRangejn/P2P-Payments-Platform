import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { RetentionWorker } from '../../src/retention/retention.worker';

/**
 * Orchestration against a fake DataSource. The real SQL (cutoff, unpublished
 * rows kept, SKIP LOCKED) is covered by test/integration/retention.int-spec.ts.
 */
const NOW = new Date('2026-12-16T12:00:00Z');
const HOUR = 3_600_000;

function setup(opts: {
  rows?: number;
  fail?: boolean;
  config?: Record<string, number>;
}) {
  let left = opts.rows ?? 0;
  const calls: Array<{ sql: string; cutoff: Date; limit: number }> = [];
  const dataSource = {
    query: jest.fn(async (sql: string, [cutoff, limit]: [Date, number]) => {
      calls.push({ sql, cutoff, limit });
      if (opts.fail) throw new Error('db down');
      const n = Math.min(limit, left);
      left -= n;
      return [[], n]; // TypeORM shape for DELETE
    }),
  };
  const values: Record<string, number> = {
    RETENTION_BATCH_SIZE: 10,
    OUTBOX_RETENTION_HOURS: 6,
    ...opts.config,
  };
  const worker = new RetentionWorker(
    dataSource as unknown as DataSource,
    {
      get: (k: string) => values[k],
    } as unknown as ConfigService,
  );
  return { worker, dataSource, calls, left: () => left };
}

describe('RetentionWorker', () => {
  it('uses the configured cutoff and only touches published outbox rows', async () => {
    const { worker, calls } = setup({ rows: 1 });
    await worker.runOnce(NOW);
    expect(calls[0].cutoff.getTime()).toBe(NOW.getTime() - 6 * HOUR);
    expect(calls[0].sql).toContain('FROM "outbox"');
    expect(calls[0].sql).toContain('"published_at" IS NOT NULL');
    expect(calls[0].sql).toContain('SKIP LOCKED');
    expect(calls[0].sql).not.toMatch(/transfers|transfer_steps/);
  });

  it('deletes in batches until a short batch and reports the total', async () => {
    const { worker, left, dataSource } = setup({ rows: 25 });
    expect(await worker.runOnce(NOW)).toEqual({ outboxRows: 25 });
    expect(left()).toBe(0);
    expect(dataSource.query).toHaveBeenCalledTimes(3); // 10 + 10 + 5
  });

  it('bounds one run to 50 batches', async () => {
    const { worker, left } = setup({
      rows: 10_000,
      config: { RETENTION_BATCH_SIZE: 1 },
    });
    expect((await worker.runOnce(NOW)).outboxRows).toBe(50);
    expect(left()).toBe(9_950);
  });

  it('a failing statement is swallowed (next run retries)', async () => {
    const { worker } = setup({ fail: true });
    await expect(worker.runOnce(NOW)).resolves.toEqual({ outboxRows: 0 });
  });

  it('overlapping calls share one run', async () => {
    const { worker, dataSource } = setup({ rows: 3 });
    const [a, b] = await Promise.all([
      worker.runOnce(NOW),
      worker.runOnce(NOW),
    ]);
    expect(a).toBe(b);
    expect(dataSource.query).toHaveBeenCalledTimes(1);
  });

  it('does not schedule a timer when the interval is 0', () => {
    const { worker } = setup({ config: { RETENTION_INTERVAL_MS: 0 } });
    const spy = jest.spyOn(global, 'setInterval');
    worker.onApplicationBootstrap();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

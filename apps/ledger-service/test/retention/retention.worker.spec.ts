import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { validateEnv } from '../../src/config/env.validation';
import { RetentionWorker } from '../../src/retention/retention.worker';

/**
 * Worker orchestration against a fake DataSource. The real SQL (cutoffs,
 * unpublished rows kept, SKIP LOCKED) is covered by
 * test/integration/retention.int-spec.ts.
 */
const NOW = new Date('2026-12-16T12:00:00Z');
const HOUR = 3_600_000;

function setup(opts: {
  /** Rows "available" per table, deleted batch by batch. */
  keys?: number;
  outbox?: number;
  failTable?: 'processed_commands' | 'outbox';
  config?: Record<string, number>;
}) {
  const left = { processed_commands: opts.keys ?? 0, outbox: opts.outbox ?? 0 };
  const calls: Array<{ table: string; cutoff: Date; limit: number }> = [];
  const dataSource = {
    query: jest.fn(async (sql: string, [cutoff, limit]: [Date, number]) => {
      const table = sql.includes('"processed_commands"')
        ? 'processed_commands'
        : 'outbox';
      calls.push({ table, cutoff, limit });
      if (opts.failTable === table) throw new Error('db down');
      const n = Math.min(limit, left[table]);
      left[table] -= n;
      return [[], n]; // TypeORM shape for DELETE
    }),
  };
  const values: Record<string, number> = {
    RETENTION_BATCH_SIZE: 10,
    IDEMPOTENCY_RETENTION_HOURS: 48,
    OUTBOX_RETENTION_HOURS: 6,
    ...opts.config,
  };
  const config = { get: (k: string) => values[k] } as unknown as ConfigService;
  const worker = new RetentionWorker(
    dataSource as unknown as DataSource,
    config,
  );
  return { worker, dataSource, calls, left };
}

describe('RetentionWorker', () => {
  it('uses a separate cutoff per table', async () => {
    const { worker, calls } = setup({ keys: 1, outbox: 1 });
    await worker.runOnce(NOW);
    const keys = calls.find((c) => c.table === 'processed_commands')!;
    const outbox = calls.find((c) => c.table === 'outbox')!;
    expect(keys.cutoff.getTime()).toBe(NOW.getTime() - 48 * HOUR);
    expect(outbox.cutoff.getTime()).toBe(NOW.getTime() - 6 * HOUR);
  });

  it('deletes in batches until a short batch and reports totals', async () => {
    const { worker, left, dataSource } = setup({ keys: 25, outbox: 10 });
    const result = await worker.runOnce(NOW);
    expect(result).toEqual({ idempotencyKeys: 25, outboxRows: 10 });
    expect(left).toEqual({ processed_commands: 0, outbox: 0 });
    // 25 keys = 10+10+5 (3 calls); 10 outbox rows = a full batch + an empty one.
    expect(dataSource.query).toHaveBeenCalledTimes(5);
  });

  it('bounds one run to 50 batches per table', async () => {
    const { worker, left } = setup({
      keys: 10_000,
      config: { RETENTION_BATCH_SIZE: 1 },
    });
    const result = await worker.runOnce(NOW);
    expect(result.idempotencyKeys).toBe(50);
    expect(left.processed_commands).toBe(9_950);
  });

  it('a failing table does not stop the other one', async () => {
    const { worker } = setup({
      keys: 5,
      outbox: 5,
      failTable: 'processed_commands',
    });
    await expect(worker.runOnce(NOW)).resolves.toEqual({
      idempotencyKeys: 0,
      outboxRows: 5,
    });
  });

  it('overlapping runs share one pass', async () => {
    const { worker, dataSource } = setup({ keys: 3 });
    const [a, b] = await Promise.all([
      worker.runOnce(NOW),
      worker.runOnce(NOW),
    ]);
    expect(a).toBe(b);
    // One pass = one call per table (3 < batch size 10).
    expect(dataSource.query).toHaveBeenCalledTimes(2);
  });

  it('does not schedule anything when the interval is 0', () => {
    const { worker } = setup({ config: { RETENTION_INTERVAL_MS: 0 } });
    worker.onApplicationBootstrap();
    expect((worker as unknown as { timer?: unknown }).timer).toBeUndefined();
  });
});

describe('env validation: retention', () => {
  const base = {
    DATABASE_HOST: 'h',
    DATABASE_USER: 'u',
    DATABASE_PASSWORD: 'p',
    DATABASE_NAME: 'n',
    JWT_ACCESS_PRIVATE_KEY_FILE: '/k',
    SERVICE_TOKEN_PUBLIC_KEY_FILES: '/s',
    JWT_REFRESH_SECRET_FILE: '/r',
    REDIS_HOST: 'redis',
    OUTBOX_RELAY_INTERVAL_MS: '0',
  };

  it('has safe defaults', () => {
    const env = validateEnv({ ...base });
    expect(env.IDEMPOTENCY_RETENTION_HOURS).toBe(168);
    expect(env.OUTBOX_RETENTION_HOURS).toBe(168);
  });

  it('refuses an idempotency window shorter than 24 h', () => {
    expect(() =>
      validateEnv({ ...base, IDEMPOTENCY_RETENTION_HOURS: '23' }),
    ).toThrow(/IDEMPOTENCY_RETENTION_HOURS/);
    expect(() =>
      validateEnv({ ...base, IDEMPOTENCY_RETENTION_HOURS: '24' }),
    ).not.toThrow();
  });

  it('bounds batch size', () => {
    expect(() => validateEnv({ ...base, RETENTION_BATCH_SIZE: '0' })).toThrow();
    expect(() =>
      validateEnv({ ...base, RETENTION_BATCH_SIZE: '10001' }),
    ).toThrow();
  });
});

import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

export interface RetentionRunResult {
  /** Rows deleted from `processed_commands` (idempotency keys). */
  idempotencyKeys: number;
  /** Published rows deleted from `outbox`. */
  outboxRows: number;
}

/** Upper bound of batches per table and run, so one run stays bounded. */
const MAX_BATCHES_PER_RUN = 50;
const HOUR_MS = 3_600_000;

/**
 * Background cleanup of two append-mostly tables (write paths stay light):
 *
 * - `processed_commands`: idempotency keys older than IDEMPOTENCY_RETENTION_HOURS.
 *   Deleting a key ends its protection: a retry with the same key after that
 *   executes again. The window therefore has a hard floor of 24 h (env
 *   validation) and must outlive any client or saga retry horizon.
 * - `outbox`: rows that are already published and older than
 *   OUTBOX_RETENTION_HOURS. Unpublished rows are never touched, however old.
 *   The event store itself is the system of record and is never pruned.
 *
 * Safe on several instances: each batch picks its rows with
 * `FOR UPDATE SKIP LOCKED`, so instances never wait on or double-delete the
 * same rows, and no leader election is needed. Batches are short single
 * statements, so a crash loses nothing: the next run continues.
 */
@Injectable()
export class RetentionWorker
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger('RetentionWorker');
  private timer?: NodeJS.Timeout;
  private running?: Promise<RetentionRunResult>;

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    const intervalMs = Number(this.config.get('RETENTION_INTERVAL_MS') ?? 0);
    if (intervalMs <= 0) return;
    this.timer = setInterval(() => {
      this.runOnce().catch((err) =>
        this.logger.error(`Retention run failed: ${String(err)}`),
      );
    }, intervalMs);
    // Never keep the process alive just for the job.
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running?.catch(() => undefined);
  }

  /**
   * One pass over both tables. `now` is injectable so tests can age rows
   * without sleeping. Overlapping calls share the run in progress.
   */
  runOnce(now: Date = new Date()): Promise<RetentionRunResult> {
    this.running ??= this.process(now).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async process(now: Date): Promise<RetentionRunResult> {
    const batchSize = Number(this.config.get('RETENTION_BATCH_SIZE') ?? 1000);
    const cutoff = (key: string, fallbackHours: number): Date =>
      new Date(
        now.getTime() - Number(this.config.get(key) ?? fallbackHours) * HOUR_MS,
      );

    // A failure in one table must not starve the other; it is retried by the
    // next run (the statements are idempotent).
    const result: RetentionRunResult = { idempotencyKeys: 0, outboxRows: 0 };
    result.idempotencyKeys = await this.purge(
      'processed_commands',
      `DELETE FROM "processed_commands" WHERE ctid IN (
         SELECT ctid FROM "processed_commands"
         WHERE "created_at" < $1
         ORDER BY "created_at"
         LIMIT $2
         FOR UPDATE SKIP LOCKED)`,
      cutoff('IDEMPOTENCY_RETENTION_HOURS', 168),
      batchSize,
    );
    result.outboxRows = await this.purge(
      'outbox',
      // `published_at IS NOT NULL` is implied by `< $1` but keeps the
      // "never delete unpublished" rule visible and matches the partial index.
      `DELETE FROM "outbox" WHERE ctid IN (
         SELECT ctid FROM "outbox"
         WHERE "published_at" IS NOT NULL AND "published_at" < $1
         ORDER BY "published_at"
         LIMIT $2
         FOR UPDATE SKIP LOCKED)`,
      cutoff('OUTBOX_RETENTION_HOURS', 168),
      batchSize,
    );
    if (result.idempotencyKeys > 0 || result.outboxRows > 0) {
      this.logger.log(
        `Retention removed ${result.idempotencyKeys} idempotency key(s), ` +
          `${result.outboxRows} published outbox row(s)`,
      );
    }
    return result;
  }

  /** Runs `sql` in batches; returns the number of deleted rows. */
  private async purge(
    table: string,
    sql: string,
    cutoff: Date,
    batchSize: number,
  ): Promise<number> {
    let total = 0;
    try {
      for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
        const res: unknown = await this.dataSource.query(sql, [
          cutoff,
          batchSize,
        ]);
        const deleted = deletedCount(res);
        total += deleted;
        if (deleted < batchSize) break;
      }
    } catch (err) {
      this.logger.warn(`Retention of ${table} failed: ${String(err)}`);
    }
    return total;
  }
}

/** TypeORM's postgres driver returns `[rows, affectedCount]` for DELETE. */
function deletedCount(res: unknown): number {
  if (Array.isArray(res) && typeof res[1] === 'number') return res[1];
  return 0;
}

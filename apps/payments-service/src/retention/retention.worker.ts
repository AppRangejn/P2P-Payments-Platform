import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

export interface RetentionRunResult {
  /** Published rows deleted from `outbox`. */
  outboxRows: number;
}

/** Upper bound of batches per run, so one run stays bounded. */
const MAX_BATCHES_PER_RUN = 50;
const HOUR_MS = 3_600_000;

/**
 * Background cleanup of the outbox (write paths stay light).
 *
 * Only rows that are already published (`published_at` set) and older than
 * OUTBOX_RETENTION_HOURS are deleted; unpublished rows are never touched,
 * however old, so the relay (which reads `published_at IS NULL`) and this job
 * work on disjoint sets. `transfers` / `transfer_steps` are the system of
 * record and carry the idempotency keys (`owner_id, idempotency_key`): they
 * are never pruned here.
 *
 * Safe on several instances: each batch picks rows with `FOR UPDATE SKIP
 * LOCKED`, so instances never wait on or double-delete the same rows. Batches
 * are single statements, so a crash loses nothing; the next run continues.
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

  /** One pass. `now` is injectable so tests age rows without sleeping. */
  runOnce(now: Date = new Date()): Promise<RetentionRunResult> {
    this.running ??= this.process(now).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async process(now: Date): Promise<RetentionRunResult> {
    const batchSize = Number(this.config.get('RETENTION_BATCH_SIZE') ?? 1000);
    const hours = Number(this.config.get('OUTBOX_RETENTION_HOURS') ?? 168);
    const cutoff = new Date(now.getTime() - hours * HOUR_MS);
    const result: RetentionRunResult = { outboxRows: 0 };
    try {
      for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
        // `published_at IS NOT NULL` is implied by `< $1` but keeps the
        // "never delete unpublished" rule visible and matches the partial index.
        const res: unknown = await this.dataSource.query(
          `DELETE FROM "outbox" WHERE ctid IN (
             SELECT ctid FROM "outbox"
             WHERE "published_at" IS NOT NULL AND "published_at" < $1
             ORDER BY "published_at"
             LIMIT $2
             FOR UPDATE SKIP LOCKED)`,
          [cutoff, batchSize],
        );
        const deleted = deletedCount(res);
        result.outboxRows += deleted;
        if (deleted < batchSize) break;
      }
    } catch (err) {
      // Retried by the next run (the statement is idempotent).
      this.logger.warn(`Retention of outbox failed: ${String(err)}`);
    }
    if (result.outboxRows > 0) {
      this.logger.log(
        `Retention removed ${result.outboxRows} published outbox row(s)`,
      );
    }
    return result;
  }
}

/** TypeORM's postgres driver returns `[rows, affectedCount]` for DELETE. */
function deletedCount(res: unknown): number {
  if (Array.isArray(res) && typeof res[1] === 'number') return res[1];
  return 0;
}

import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';

const MAX_BATCHES_PER_RUN = 50;

/**
 * TypeORM returns `[rows, affectedCount]` for DELETE/UPDATE ... RETURNING
 * (and plain rows for SELECT/INSERT). Normalise, or `rows.length` would be 2
 * and the batch loop would never see a short batch.
 */
function returnedRows<T>(result: unknown): T[] {
  if (
    Array.isArray(result) &&
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number'
  ) {
    return result[0] as T[];
  }
  return result as T[];
}
const HOUR_MS = 3_600_000;

/**
 * Background cleanup of `processed_events` (the dedupe ids). Rows must outlive
 * Kafka's own retention, or a replayed old event would be treated as new: the
 * default window (14 d) is twice the broker default (7 d). The feed
 * (`activity_items`) is the user's history and is never pruned here.
 *
 * Safe with several instances: each batch picks rows with `FOR UPDATE SKIP
 * LOCKED`; batches are single statements, so a crash loses nothing.
 */
@Injectable()
export class RetentionWorker
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger('RetentionWorker');
  private timer?: NodeJS.Timeout;
  private running?: Promise<number>;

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
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running?.catch(() => undefined);
  }

  /** One pass; `now` is injectable so tests age rows without sleeping. */
  runOnce(now: Date = new Date()): Promise<number> {
    this.running ??= this.process(now).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async process(now: Date): Promise<number> {
    const hours = Number(
      this.config.get('PROCESSED_EVENTS_RETENTION_HOURS') ?? 336,
    );
    const batch = Number(this.config.get('RETENTION_BATCH_SIZE') ?? 1000);
    const cutoff = new Date(now.getTime() - hours * HOUR_MS);
    let total = 0;
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      const result = await this.dataSource.query(
        `DELETE FROM processed_events
          WHERE event_id IN (
            SELECT event_id FROM processed_events
             WHERE processed_at < $1
             ORDER BY processed_at
             LIMIT $2
             FOR UPDATE SKIP LOCKED)
         RETURNING event_id`,
        [cutoff, batch],
      );
      const rows = returnedRows<{ event_id: string }>(result);
      total += rows.length;
      if (rows.length < batch) break;
    }
    if (total > 0)
      this.logger.log(`Retention removed ${total} processed event id(s)`);
    return total;
  }
}

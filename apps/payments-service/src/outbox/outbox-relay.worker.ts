import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { nextDelayMs, toOutboundMessage } from './outbox-envelope';
import { OUTBOX_PUBLISHER, OutboxPublisher } from './outbox-publisher';
import { OutboxRelayStore } from './outbox-relay.store';

export interface RelayRunResult {
  published: number;
  batches: number;
  /** Another instance is the active relay; this run did nothing. */
  lockHeld: boolean;
}

/** Bound per run so one run cannot monopolise the pool after a long outage. */
const MAX_BATCHES_PER_RUN = 50;

/**
 * Background job that moves outbox rows to Kafka (ADR 0001). It lives off the
 * request path: writers only insert outbox rows in their own transaction and
 * never wait for the broker, and a Kafka outage never fails a money command.
 *
 * Failure policy: a failed batch is rolled back and retried from the same
 * oldest row. A failing row is never skipped, because skipping would lose the
 * event or reorder an account; the loop backs off exponentially instead, and
 * rows simply accumulate in the table until the broker is back.
 */
@Injectable()
export class OutboxRelayWorker
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger('OutboxRelayWorker');
  private timer?: NodeJS.Timeout;
  private running?: Promise<RelayRunResult>;
  private stopped = false;
  private failures = 0;

  constructor(
    private readonly store: OutboxRelayStore,
    @Inject(OUTBOX_PUBLISHER) private readonly publisher: OutboxPublisher,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    if (this.intervalMs() <= 0) return;
    this.schedule(0);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    // Let the in-flight batch finish (commit or roll back) before closing.
    await this.running?.catch(() => undefined);
    await this.publisher.close();
  }

  /**
   * One pass: publishes batches until the table has no more unpublished rows
   * (or the per-run cap). Overlapping calls share the run in progress.
   * Rejects when the broker or the database fails; the schedule loop backs off.
   */
  runOnce(): Promise<RelayRunResult> {
    this.running ??= this.process()
      .then((result) => {
        this.failures = 0;
        return result;
      })
      .catch((err: unknown) => {
        this.failures++;
        throw err;
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  /** Consecutive failed runs (0 = healthy); handy for health/metrics later. */
  get consecutiveFailures(): number {
    return this.failures;
  }

  private async process(): Promise<RelayRunResult> {
    const batchSize = Number(this.config.get('OUTBOX_RELAY_BATCH_SIZE') ?? 200);
    const total: RelayRunResult = { published: 0, batches: 0, lockHeld: true };
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      // Cooperative shutdown: finish the batch in flight, start no new one.
      if (this.stopped) break;
      const batch = await this.store.relayBatch(batchSize, (rows) =>
        this.publisher.publish(rows.map(toOutboundMessage)),
      );
      if (!batch.lockHeld) {
        // Reported as "not the active relay" only if we did nothing at all.
        if (total.batches === 0) total.lockHeld = false;
        break;
      }
      if (batch.published === 0) break;
      total.published += batch.published;
      total.batches++;
      if (batch.published < batchSize) break;
    }
    if (total.published > 0) {
      this.logger.log(
        `Published ${total.published} outbox message(s) in ${total.batches} batch(es)`,
      );
    }
    return total;
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.runOnce()
        .catch((err: unknown) =>
          this.logger.error(
            `Outbox relay failed (${this.failures} in a row, will retry): ${String(err)}`,
          ),
        )
        .finally(() =>
          this.schedule(nextDelayMs(this.intervalMs(), this.failures)),
        );
    }, delayMs);
    // Never keep the process alive just for the job.
    this.timer.unref();
  }

  private intervalMs(): number {
    return Number(this.config.get('OUTBOX_RELAY_INTERVAL_MS') ?? 0);
  }
}

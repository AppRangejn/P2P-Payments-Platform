import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { decideExpireHold } from './application/hold-commands';
import { LedgerStore } from './infrastructure/ledger-store';

export interface ExpiryRunResult {
  expired: number;
  /** Not expired by this run: closed or not due by the time we got the lock. */
  skipped: number;
  /** Busy accounts / transient errors; picked up again by the next run. */
  failed: number;
}

/** Upper bound of batches per run so one run cannot starve the event loop. */
const MAX_BATCHES_PER_RUN = 20;

/**
 * Background job that closes holds whose deadline passed (spec §4.2; a saga
 * that died must not keep a user's money reserved forever). Runs off the
 * request path (write paths stay light).
 *
 * Safe to run on several instances at once: each hold is closed by its own
 * ledger transaction that re-checks the hold under the account lock, so the
 * second instance sees "already closed" and does nothing. The job needs no
 * leader election and a crash between holds loses nothing: the next run
 * selects whatever is still active and overdue.
 */
@Injectable()
export class HoldExpiryWorker
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger('HoldExpiryWorker');
  private timer?: NodeJS.Timeout;
  private running?: Promise<ExpiryRunResult>;

  constructor(
    private readonly ledger: LedgerStore,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    const intervalMs = Number(this.config.get('HOLD_EXPIRY_INTERVAL_MS') ?? 0);
    if (intervalMs <= 0) return;
    this.timer = setInterval(() => {
      this.runOnce().catch((err) =>
        this.logger.error(`Hold expiry run failed: ${String(err)}`),
      );
    }, intervalMs);
    // Never keep the process alive just for the job.
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    // Let an in-flight batch finish before the pool closes.
    await this.running?.catch(() => undefined);
  }

  /**
   * One pass over overdue holds. `now` is injectable so tests can pit the
   * job against a capture/release without sleeping. Overlapping calls share
   * the run in progress instead of piling up.
   */
  runOnce(now: Date = new Date()): Promise<ExpiryRunResult> {
    this.running ??= this.process(now).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async process(now: Date): Promise<ExpiryRunResult> {
    const batchSize = Number(this.config.get('HOLD_EXPIRY_BATCH_SIZE') ?? 100);
    const total: ExpiryRunResult = { expired: 0, skipped: 0, failed: 0 };
    // Holds that failed in this run: skipped by later batches, retried next run.
    const failedIds: string[] = [];
    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
      const due = await this.ledger.findExpiredHolds(now, batchSize, failedIds);
      for (const { holdId, accountId } of due) {
        try {
          const result = await this.ledger.execute({
            lock: [accountId],
            holds: [holdId],
            // No idempotency key: the command is naturally idempotent (the
            // hold closes at most once) and the system has no client to retry.
            metadata: { actor: { type: 'system', id: 'hold-expiry' } },
            decide: (uow) => ({
              status: 200,
              body: decideExpireHold(uow, { holdId, now }),
            }),
          });
          const outcome = (result.body as { outcome: string }).outcome;
          if (outcome === 'expired') total.expired++;
          else total.skipped++;
        } catch (err) {
          // One stuck hold (busy account, lock timeout) must not block the
          // others; it stays active and is retried by the next run.
          total.failed++;
          failedIds.push(holdId);
          this.logger.warn(`Could not expire hold ${holdId}: ${String(err)}`);
        }
      }
      // Every hold of a batch either progressed or joined `failedIds`, so the
      // next batch always holds new rows; a short batch means we are done.
      if (due.length < batchSize) break;
    }
    if (total.expired > 0) {
      this.logger.log(`Expired ${total.expired} hold(s)`);
    }
    return total;
  }
}

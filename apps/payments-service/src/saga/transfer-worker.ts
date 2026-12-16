import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SagaExecutor } from './saga-executor';
import { SagaTransfer, TransferRepository } from './transfer-repository';
import { isTerminal } from './transfer-state';

/** Upper bound of steps one claim may chain (guards against a logic loop). */
const MAX_STEPS_PER_CLAIM = 12;

/**
 * Background saga driver: poll → claim a batch (lease) → run each transfer
 * step by step until it has to wait (retry) or ends.
 *
 * Why a poll loop on the database instead of consuming our own events:
 * the transfer row IS the queue and the source of truth, so a lost message,
 * a crashed worker or a restart can never strand a saga (spec §4.3). Several
 * instances are safe: claims use SKIP LOCKED + a lease, results are written
 * with an optimistic version check, and ledger calls are idempotent.
 */
@Injectable()
export class TransferWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TransferWorker.name);
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;
  private inFlight: Promise<unknown> = Promise.resolve();

  private readonly enabled: boolean;
  private readonly pollMs: number;
  private readonly batch: number;
  private readonly leaseSeconds: number;

  constructor(
    config: ConfigService,
    private readonly repo: TransferRepository,
    private readonly executor: SagaExecutor,
  ) {
    this.enabled = config.getOrThrow<boolean>('WORKER_ENABLED');
    this.pollMs = config.getOrThrow<number>('WORKER_POLL_MS');
    this.batch = config.getOrThrow<number>('WORKER_BATCH');
    this.leaseSeconds = config.getOrThrow<number>('WORKER_LEASE_SECONDS');
  }

  onApplicationBootstrap(): void {
    if (this.enabled) this.schedule(0);
  }

  /** Stops polling and waits for the transfers already in progress. */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    await this.inFlight;
  }

  private schedule(delayMs: number): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.tick().finally(() => this.schedule(this.pollMs));
    }, delayMs);
  }

  /** One poll. Public so tests can drive the saga deterministically. */
  async tick(): Promise<number> {
    let claimed: SagaTransfer[];
    try {
      claimed = await this.repo.claimDue(this.batch, this.leaseSeconds);
    } catch (e) {
      this.logger.error(`claim failed: ${(e as Error).message}`);
      return 0;
    }
    await Promise.allSettled(claimed.map((t) => this.drive(t)));
    return claimed.length;
  }

  private async drive(start: SagaTransfer): Promise<void> {
    let row: SagaTransfer | undefined = start;
    try {
      for (let i = 0; row && i < MAX_STEPS_PER_CLAIM; i++) {
        const next: SagaTransfer | undefined = await this.executor.runStep(row);
        // undefined: lost the race; a retry/terminal write dropped the lease
        // (locked_until NULL) - either way this claim is over.
        if (!next || isTerminal(next.state) || next.locked_until === null) {
          return;
        }
        row = next;
      }
      // Step budget used up while still advancing: hand the lease back so
      // the next poll continues immediately.
      if (row) await this.repo.release(row.id, row.version);
    } catch (e) {
      // Unexpected bug or database error. The lease expires by itself and
      // the transfer is retried; state is never guessed.
      this.logger.error(
        `transfer ${start.id} step failed: ${(e as Error).message}`,
      );
    }
  }
}

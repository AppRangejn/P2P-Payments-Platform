import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { Currency } from '../money/currencies';
import { formatMinor } from '../money/money';
import { EVENTS_TOPIC } from '../transfers/transfers.service';

interface DueShare {
  id: string;
  bill_id: string;
  participant_user_id: string;
  amount_minor: string;
  reminders_sent: number;
  initiator_id: string;
  currency: Currency;
  due_at: Date;
}

/**
 * Overdue-share reminders (spec §4.2: configurable, delivered as an event).
 *
 * A background job, never on the request path. Policy (env): the first
 * reminder is due at the bill's `dueAt`, then every
 * SPLIT_REMINDER_INTERVAL_HOURS, at most SPLIT_REMINDER_MAX times per share.
 *
 * The share row is the only state: one transaction claims due shares
 * (`FOR UPDATE SKIP LOCKED`, so replicas never take the same share),
 * advances `reminders_sent` / `next_reminder_at` and writes the
 * `SplitShareOverdue` outbox row, so a crash either did all of it or none of
 * it: no lost and no duplicated reminder. The event is then delivered by the
 * normal outbox relay. A share with a live (non-failed) payment is skipped:
 * it stays due, so it is reminded again if that payment fails.
 */
@Injectable()
export class SplitReminderWorker
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(SplitReminderWorker.name);
  private timer?: NodeJS.Timeout;
  private stopping = false;
  private inFlight: Promise<unknown> = Promise.resolve();

  private readonly enabled: boolean;
  private readonly pollMs: number;
  private readonly intervalHours: number;
  private readonly max: number;
  private readonly batch: number;

  constructor(
    private readonly dataSource: DataSource,
    config: ConfigService,
  ) {
    this.enabled = config.getOrThrow<boolean>('SPLIT_REMINDERS_ENABLED');
    this.pollMs = config.getOrThrow<number>('SPLIT_REMINDER_POLL_MS');
    this.intervalHours = config.getOrThrow<number>(
      'SPLIT_REMINDER_INTERVAL_HOURS',
    );
    this.max = config.getOrThrow<number>('SPLIT_REMINDER_MAX');
    this.batch = config.getOrThrow<number>('SPLIT_REMINDER_BATCH');
  }

  onApplicationBootstrap(): void {
    if (this.enabled && this.max > 0) this.schedule(this.pollMs);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    await this.inFlight;
  }

  private schedule(delayMs: number): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.tick()
        .catch((e) =>
          this.logger.error(`reminder run failed: ${(e as Error).message}`),
        )
        .finally(() => this.schedule(this.pollMs));
    }, delayMs);
    this.timer.unref();
  }

  /** One pass; returns how many reminders were emitted. Public for tests. */
  async tick(): Promise<number> {
    return this.dataSource.transaction('READ COMMITTED', async (tx) => {
      const due: DueShare[] = await tx.query(
        `SELECT s.id, s.bill_id, s.participant_user_id, s.amount_minor,
                s.reminders_sent, b.initiator_id, b.currency, b.due_at
           FROM split_shares s JOIN split_bills b ON b.id = s.bill_id
          WHERE s.status = 'UNPAID'
            AND s.next_reminder_at <= now()
            AND s.reminders_sent < $1
            AND NOT EXISTS (SELECT 1 FROM transfers t
                             WHERE t.split_share_id = s.id AND t.state <> 'FAILED')
          ORDER BY s.next_reminder_at
          LIMIT $2
            FOR UPDATE OF s SKIP LOCKED`,
        [this.max, this.batch],
      );
      for (const share of due) {
        const number = share.reminders_sent + 1;
        await tx.query(
          `UPDATE split_shares
              SET reminders_sent = $2::int,
                  next_reminder_at = CASE WHEN $2::int >= $3::int THEN NULL
                                     ELSE now() + ($4::int * interval '1 hour') END
            WHERE id = $1`,
          [share.id, number, this.max, this.intervalHours],
        );
        // Ids and amounts only (no emails on the bus).
        const payload = {
          billId: share.bill_id,
          shareId: share.id,
          initiatorId: share.initiator_id,
          participantUserId: share.participant_user_id,
          amount: formatMinor(BigInt(share.amount_minor), share.currency),
          currency: share.currency,
          dueAt: share.due_at.toISOString(),
          reminderNumber: number,
        };
        await tx.query(
          `INSERT INTO outbox
             (event_id, topic, message_key, type, schema_version, payload, headers)
           VALUES ($1, $2, $3, 'SplitShareOverdue', 1, $4::jsonb, '{}'::jsonb)`,
          [randomUUID(), EVENTS_TOPIC, share.bill_id, JSON.stringify(payload)],
        );
      }
      return due.length;
    });
  }
}

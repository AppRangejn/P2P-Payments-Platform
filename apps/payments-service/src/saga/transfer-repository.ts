import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { formatMinor } from '../money/money';
import { writeOutbox } from '../outbox/write-outbox';
import { TransferRow } from '../transfers/transfer-view';
import { FailureReason, TransferState, isTerminal } from './transfer-state';
import { currentTraceparent } from '../observability/trace-context';
import { settleShare } from '../split/split-settlement';

/**
 * Kafka headers of a saga event. The active span (the saga step that caused
 * the transition) is the parent the consumer should continue; the stored
 * creation context is the fallback when the step runs untraced.
 */
function eventHeaders(row: TransferRow): Record<string, string> {
  const traceparent = currentTraceparent() ?? row.traceparent ?? undefined;
  return {
    'correlation-id': row.correlation_id,
    ...(traceparent ? { traceparent } : {}),
  };
}

/**
 * TypeORM's raw `query()` returns `[rows, affectedCount]` for UPDATE/DELETE
 * (Postgres driver) but plain `rows` for SELECT/INSERT. `UPDATE ... RETURNING`
 * must be unwrapped, or the "rows" would be `[[row], 1]`.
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

/** A `transfers` row with the saga-only columns. */
export interface SagaTransfer extends TransferRow {
  recipient_user_id: string | null;
  recipient_account_id: string | null;
  quote_expires_at: Date | null;
  hold_expires_seconds: number | null;
  version: number;
  locked_until: Date | null;
  /** Split Bill share this transfer pays, if any (ADR 0013). */
  split_share_id: string | null;
}

/** One persisted step attempt (audit trail and timings). */
export interface StepRecord {
  step: string;
  attempt: number;
  outcome: 'ok' | 'rejected' | 'transient' | 'skipped';
  /** Our own code only; never an upstream (ledger) code or body. */
  errorCode: string | null;
  startedAt: Date;
  finishedAt: Date;
}

/** What to write when a step finishes. */
export interface Transition {
  to: TransferState;
  /** undefined = keep, null = clear. */
  reason?: FailureReason | null;
  attempts: number;
  /** Delay until the next attempt, from the database clock. */
  delayMs: number;
  /** Fixed once, when the hold is about to be requested (retries reuse it). */
  holdExpiresSeconds?: number;
  /** Keep the worker lease (the same worker goes on with the next step). */
  keepLease: boolean;
  patch?: {
    recipientUserId: string;
    recipientAccountId: string;
    creditMinor: bigint | null;
    fxRate: string | null;
    quoteExpiresAt: Date | null;
  };
}

/**
 * All saga writes. Rules this class enforces:
 *
 * - claiming is one short statement (`FOR UPDATE SKIP LOCKED` + lease): the
 *   row lock is never held across an HTTP call;
 * - a result is written with an optimistic `version` check, so a worker that
 *   lost its lease (slow call, crash, restart) cannot overwrite the winner;
 * - the state change, its audit row and its outbox event are ONE transaction
 *   (ADR 0001): no event without the transition and no transition without
 *   its event.
 */
@Injectable()
export class TransferRepository {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async claimDue(limit: number, leaseSeconds: number): Promise<SagaTransfer[]> {
    // Terminal states are excluded by the partial index predicate too.
    const result = await this.dataSource.query(
      `UPDATE transfers
          SET locked_until = now() + ($2 * interval '1 second')
        WHERE id IN (
          SELECT id FROM transfers
           WHERE state NOT IN ('COMPLETED', 'FAILED')
             AND next_attempt_at <= now()
             AND (locked_until IS NULL OR locked_until < now())
           ORDER BY next_attempt_at
           LIMIT $1
           FOR UPDATE SKIP LOCKED)
        RETURNING *`,
      [limit, leaseSeconds],
    );
    return returnedRows<SagaTransfer>(result);
  }

  /**
   * When the latest audit row of `step` was finished (null = never ran). Stable
   * across retries of later steps, so it can anchor a time window.
   */
  async lastStepFinishedAt(
    transferId: string,
    step: string,
  ): Promise<Date | null> {
    const rows = returnedRows<{ finished_at: Date }>(
      await this.dataSource.query(
        `SELECT max(finished_at) AS finished_at
           FROM transfer_steps WHERE transfer_id = $1 AND step = $2`,
        [transferId, step],
      ),
    );
    return rows[0]?.finished_at ?? null;
  }

  /** Gives the lease back after a crash-free early exit (not required for safety). */
  async release(id: string, version: number): Promise<void> {
    await this.dataSource.query(
      `UPDATE transfers SET locked_until = NULL WHERE id = $1 AND version = $2`,
      [id, version],
    );
  }

  /**
   * Applies a transition if the row is still at `current.version`.
   * Returns the new row, or undefined when someone else got there first
   * (nothing was written; the caller just stops working on this transfer).
   */
  async apply(
    current: SagaTransfer,
    t: Transition,
    step: StepRecord | undefined,
    leaseSeconds: number,
  ): Promise<SagaTransfer | undefined> {
    return this.dataSource.transaction('READ COMMITTED', async (tx) => {
      const reason = t.reason === undefined ? current.failure_reason : t.reason;
      const p = t.patch;
      const result = await tx.query(
        `UPDATE transfers SET
            state = $3,
            failure_reason = $4,
            attempts = $5,
            next_attempt_at = now() + ($6 * interval '1 millisecond'),
            locked_until = CASE WHEN $7::boolean
                           THEN now() + ($8 * interval '1 second') END,
            recipient_user_id = COALESCE($9::uuid, recipient_user_id),
            recipient_account_id = COALESCE($10::uuid, recipient_account_id),
            credit_minor = COALESCE($11::bigint, credit_minor),
            fx_rate = COALESCE($12, fx_rate),
            quote_expires_at = COALESCE($13::timestamptz, quote_expires_at),
            hold_expires_seconds = COALESCE($14::int, hold_expires_seconds),
            version = version + 1,
            updated_at = now()
          WHERE id = $1 AND version = $2
          RETURNING *`,
        [
          current.id,
          current.version,
          t.to,
          reason,
          t.attempts,
          Math.max(0, Math.floor(t.delayMs)),
          t.keepLease,
          leaseSeconds,
          p?.recipientUserId ?? null,
          p?.recipientAccountId ?? null,
          p?.creditMinor === undefined || p?.creditMinor === null
            ? null
            : p.creditMinor.toString(),
          p?.fxRate ?? null,
          p?.quoteExpiresAt ?? null,
          t.holdExpiresSeconds ?? null,
        ],
      );
      const next = returnedRows<SagaTransfer>(result)[0];
      if (!next) return undefined;

      if (step) {
        await tx.query(
          `INSERT INTO transfer_steps
             (transfer_id, step, attempt, outcome, error_code, started_at, finished_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            current.id,
            step.step,
            step.attempt,
            step.outcome,
            step.errorCode,
            step.startedAt,
            step.finishedAt,
          ],
        );
      }
      if (next.state !== current.state) {
        await this.writeEvent(tx, next);
        // Split Bill: settle the share in the SAME transaction as COMPLETED.
        if (next.state === 'COMPLETED' && next.split_share_id) {
          await settleShare(tx, next.split_share_id, eventHeaders(next));
        }
      }
      return next;
    });
  }

  private async writeEvent(
    tx: { query: (sql: string, params: unknown[]) => Promise<unknown> },
    row: SagaTransfer,
  ): Promise<void> {
    const type =
      row.state === 'COMPLETED'
        ? 'TransferCompleted'
        : row.state === 'FAILED'
          ? 'TransferFailed'
          : 'TransferStatusChanged';
    // No emails and no upstream bodies on the bus; ids and amounts only.
    const payload = {
      transferId: row.id,
      ownerId: row.owner_id,
      recipientUserId: row.recipient_user_id,
      state: row.state,
      amount: formatMinor(BigInt(row.amount_minor), row.currency),
      currency: row.currency,
      credit:
        row.credit_minor === null
          ? null
          : {
              amount: formatMinor(BigInt(row.credit_minor), row.to_currency),
              currency: row.to_currency,
            },
      ...(row.state === 'FAILED' ? { reason: row.failure_reason } : {}),
      terminal: isTerminal(row.state),
    };
    await writeOutbox(tx, {
      type,
      key: row.id,
      payload,
      headers: eventHeaders(row),
    });
  }
}

import { Currency } from '../money/currencies';
import { formatMinor } from '../money/money';
import {
  FailureReason,
  PublicStatus,
  TransferState,
  publicStatus,
} from '../saga/transfer-state';

/** `transfers` row as `pg` returns it (bigint and uuid arrive as strings). */
export interface TransferRow {
  id: string;
  owner_id: string;
  idempotency_key: string;
  request_hash: string;
  correlation_id: string;
  /** W3C trace context of the creating request (ADR 0008); null if untraced. */
  traceparent?: string | null;
  from_wallet_id: string;
  to_identifier: string;
  amount_minor: string;
  currency: Currency;
  to_currency: Currency;
  credit_minor: string | null;
  fx_rate: string | null;
  state: TransferState;
  failure_reason: FailureReason | null;
  attempts: number;
  next_attempt_at: Date;
  deadline_at: Date;
  created_at: Date;
  updated_at: Date;
}

export interface TransferStepRow {
  step: string;
  attempt: number;
  outcome: string;
  error_code: string | null;
  started_at: Date;
  finished_at: Date;
}

export interface TransferView {
  id: string;
  status: PublicStatus;
  state: TransferState;
  failureReason: FailureReason | null;
  fromWalletId: string;
  toWalletIdentifier: string;
  amount: string;
  currency: Currency;
  /** Present only for a cross-currency transfer, once the quote is known. */
  credit: { amount: string; currency: Currency; rate: string | null } | null;
  createdAt: string;
  updatedAt: string;
  steps: Array<{
    step: string;
    attempt: number;
    outcome: string;
    errorCode: string | null;
    startedAt: string;
    durationMs: number;
  }>;
}

/**
 * Public representation. Only our own fields: no idempotency key, request
 * hash, owner or any upstream (ledger) body. Amounts are strings: minor units
 * never pass through `Number`.
 */
export function toTransferView(
  row: TransferRow,
  steps: TransferStepRow[],
  now: Date,
): TransferView {
  return {
    id: row.id,
    status: publicStatus({
      state: row.state,
      attempts: row.attempts,
      nextAttemptAt: row.next_attempt_at,
      now,
    }),
    state: row.state,
    failureReason: row.failure_reason,
    fromWalletId: row.from_wallet_id,
    toWalletIdentifier: row.to_identifier,
    amount: formatMinor(BigInt(row.amount_minor), row.currency),
    currency: row.currency,
    credit:
      row.credit_minor === null
        ? null
        : {
            amount: formatMinor(BigInt(row.credit_minor), row.to_currency),
            currency: row.to_currency,
            rate: row.fx_rate,
          },
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    steps: steps.map((s) => ({
      step: s.step,
      attempt: s.attempt,
      outcome: s.outcome,
      errorCode: s.error_code,
      startedAt: s.started_at.toISOString(),
      durationMs: s.finished_at.getTime() - s.started_at.getTime(),
    })),
  };
}

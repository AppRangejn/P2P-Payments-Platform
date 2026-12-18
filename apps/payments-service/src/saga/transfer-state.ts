/**
 * Transfer saga state machine (ADR 0004, amended in step 6).
 *
 * The state is persisted BEFORE the side effect it triggers, so after a crash
 * the saga can tell what may already have happened in ledger:
 *
 *   CREATED → RISK_CHECKED → RESOLVED → HOLDING → HELD → CAPTURING → COMPLETED
 *
 *   HOLDING   a hold request may be in flight or committed (outcome unknown)
 *   CAPTURING a capture request may be in flight or committed
 *   COMPENSATING the hold is being released; ends in FAILED (or COMPLETED when
 *             the release learns that the capture actually committed)
 *
 * "Retry pending" is not a state: it is derived (see `publicStatus`), because
 * a retry is just the same step attempted later.
 */
export const TRANSFER_STATES = [
  'CREATED',
  'RISK_CHECKED',
  'RESOLVED',
  'HOLDING',
  'HELD',
  'CAPTURING',
  'COMPENSATING',
  'COMPLETED',
  'FAILED',
] as const;

export type TransferState = (typeof TRANSFER_STATES)[number];

export const TERMINAL_STATES: readonly TransferState[] = [
  'COMPLETED',
  'FAILED',
];

export function isTerminal(state: TransferState): boolean {
  return TERMINAL_STATES.includes(state);
}

/** Machine-readable failure reasons (stored, exposed, put into events). */
export const FAILURE_REASONS = [
  'risk_limit_exceeded',
  'daily_limit_exceeded',
  'recipient_unavailable',
  'quote_unavailable',
  'quote_expired',
  'insufficient_funds',
  'source_wallet_unavailable',
  'currency_mismatch',
  'fx_mismatch',
  'hold_expired',
  'deadline_exceeded',
  'retries_exhausted',
  'ledger_rejected',
  'internal_error',
] as const;

export type FailureReason = (typeof FAILURE_REASONS)[number];

/**
 * Reasons that mean "we stopped waiting for a place-hold answer we never saw":
 * the request may still commit in ledger later, so compensation keeps asking
 * for the hold until the settle window has passed.
 */
export function isGiveUpReason(reason: FailureReason | undefined | null) {
  return reason === 'deadline_exceeded' || reason === 'retries_exhausted';
}

const ALLOWED: Record<TransferState, readonly TransferState[]> = {
  CREATED: ['RISK_CHECKED', 'FAILED'],
  RISK_CHECKED: ['RESOLVED', 'FAILED'],
  RESOLVED: ['HOLDING', 'FAILED'],
  // Definite rejection = the hold never existed (FAILED); unknown outcome
  // past the deadline = it might exist (COMPENSATING releases it).
  HOLDING: ['HELD', 'FAILED', 'COMPENSATING'],
  HELD: ['CAPTURING', 'COMPENSATING'],
  // FAILED without release is only for HOLD_NOT_ACTIVE: ledger already
  // closed the hold, nothing is left to release.
  CAPTURING: ['COMPLETED', 'COMPENSATING', 'FAILED'],
  COMPENSATING: ['FAILED', 'COMPLETED'],
  COMPLETED: [],
  FAILED: [],
};

export class InvalidTransitionError extends Error {
  constructor(from: TransferState, to: TransferState) {
    super(`Invalid transfer transition ${from} -> ${to}`);
  }
}

export function canTransition(from: TransferState, to: TransferState): boolean {
  return ALLOWED[from].includes(to);
}

/** Every persisted transition goes through here (defence against bugs). */
export function assertTransition(from: TransferState, to: TransferState): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

export type PublicStatus =
  'processing' | 'retry_pending' | 'compensating' | 'completed' | 'failed';

/** Status shown to clients; `retry_pending` is derived, not stored. */
export function publicStatus(input: {
  state: TransferState;
  attempts: number;
  nextAttemptAt: Date;
  now: Date;
}): PublicStatus {
  if (input.state === 'COMPLETED') return 'completed';
  if (input.state === 'FAILED') return 'failed';
  // Waiting for a later attempt: after a failed try (attempts > 0) or because
  // the circuit breaker is open (no request was sent, attempts stays 0).
  if (input.nextAttemptAt.getTime() > input.now.getTime()) {
    return 'retry_pending';
  }
  return input.state === 'COMPENSATING' ? 'compensating' : 'processing';
}

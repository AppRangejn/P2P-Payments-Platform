import { LedgerOutcome } from '../ledger-client/ledger-outcome';
import { FailureReason, TransferState, isGiveUpReason } from './transfer-state';

/**
 * Pure decisions of the saga: "given this state and this answer from ledger,
 * what happens next?". No I/O, so the whole compensation table of ADR 0004
 * is unit-tested without Nest or a database.
 *
 * Golden rule: an unknown outcome is not a failure. Whether we may give up
 * depends on what could already have happened in ledger:
 *
 *   before HOLDING  nothing happened      → FAILED is safe
 *   HOLDING         a hold may exist      → release it (COMPENSATING)
 *   CAPTURING       money may have moved  → keep retrying, never release
 *   COMPENSATING    release may have run  → keep retrying (idempotent)
 */
export type Decision =
  /** Persist the next state. `reason` is stored when it is a failure path. */
  | { kind: 'advance'; to: TransferState; reason?: FailureReason }
  /**
   * Same step again later. `countAttempt` is false when no request was sent
   * (circuit open): that is not an attempt, only waiting.
   */
  | { kind: 'retry'; countAttempt: boolean };

export interface StepContext {
  now: Date;
  deadlineAt: Date;
  /** Failed attempts of the current step so far (before this outcome). */
  attempts: number;
  maxAttempts: number;
  /** Reason recorded when compensation began; used when it ends. */
  compensationReason?: FailureReason;
  /**
   * When the last place-hold attempt gave up on its answer (null/undefined =
   * none was ever sent). A request we stopped waiting for may still commit in
   * ledger for up to its statement + lock timeouts afterwards.
   */
  lastHoldAttemptAt?: Date | null;
  /** Window after `lastHoldAttemptAt` in which such a late commit can land. */
  holdSettleMs?: number;
}

const retry = (outcome: LedgerOutcome): Decision => ({
  kind: 'retry',
  countAttempt: !(
    outcome.kind === 'transient' && outcome.reason === 'breaker_open'
  ),
});

/**
 * Why a step stops retrying, or undefined to keep retrying. The two reasons
 * are kept apart because they mean different things to an operator: the
 * deadline passed (slow ledger) versus the attempt budget ran out (ledger
 * unreachable for a few seconds, e.g. a restart).
 */
function giveUp(
  ctx: StepContext,
  outcome: LedgerOutcome,
): FailureReason | undefined {
  const pastDeadline = ctx.now.getTime() >= ctx.deadlineAt.getTime();
  // A request that was never sent cannot exhaust the budget.
  if (outcome.kind === 'transient' && outcome.reason === 'breaker_open') {
    return pastDeadline ? 'deadline_exceeded' : undefined;
  }
  if (pastDeadline) return 'deadline_exceeded';
  return ctx.attempts + 1 >= ctx.maxAttempts ? 'retries_exhausted' : undefined;
}

/** Step: resolve the recipient account. Nothing exists yet, FAILED is safe. */
export function decideResolve(
  outcome: LedgerOutcome,
  ctx: StepContext,
): Decision {
  if (outcome.kind === 'ok') return { kind: 'advance', to: 'RESOLVED' };
  if (outcome.kind === 'rejected') {
    // Unknown user and any other refusal look the same to the sender (no
    // account enumeration).
    return { kind: 'advance', to: 'FAILED', reason: 'recipient_unavailable' };
  }
  const resolveGiveUp = giveUp(ctx, outcome);
  if (resolveGiveUp) {
    return { kind: 'advance', to: 'FAILED', reason: resolveGiveUp };
  }
  return retry(outcome);
}

const HOLD_REJECTIONS: Record<string, FailureReason> = {
  INSUFFICIENT_FUNDS: 'insufficient_funds',
  ACCOUNT_NOT_FOUND: 'source_wallet_unavailable',
  ACCOUNT_BLOCKED: 'source_wallet_unavailable',
  CURRENCY_MISMATCH: 'currency_mismatch',
};

/** Step: place the hold on the sender's account. */
export function decideHold(outcome: LedgerOutcome, ctx: StepContext): Decision {
  if (outcome.kind === 'ok') return { kind: 'advance', to: 'HELD' };
  if (outcome.kind === 'rejected') {
    // The id is ours and deterministic, so "already exists" means an earlier
    // attempt did create it: release it, do not pretend it is not there.
    if (outcome.code === 'HOLD_ALREADY_EXISTS') {
      return {
        kind: 'advance',
        to: 'COMPENSATING',
        reason: 'internal_error',
      };
    }
    // A rejected command was rolled back: no hold exists, FAILED is safe.
    return {
      kind: 'advance',
      to: 'FAILED',
      reason: HOLD_REJECTIONS[outcome.code] ?? 'ledger_rejected',
    };
  }
  const holdGiveUp = giveUp(ctx, outcome);
  if (holdGiveUp) {
    // The hold may have been placed even though we never saw the answer.
    return { kind: 'advance', to: 'COMPENSATING', reason: holdGiveUp };
  }
  return retry(outcome);
}

const CAPTURE_REJECTIONS: Record<string, FailureReason> = {
  ACCOUNT_BLOCKED: 'recipient_unavailable',
  ACCOUNT_NOT_FOUND: 'recipient_unavailable',
  CURRENCY_MISMATCH: 'currency_mismatch',
  SAME_ACCOUNT: 'recipient_unavailable',
  FX_AMOUNT_MISMATCH: 'fx_mismatch',
  BALANCE_LIMIT_EXCEEDED: 'recipient_unavailable',
  HOLD_EXPIRED: 'hold_expired',
};

/** Step: capture the hold (debit + credit in one ledger transaction). */
export function decideCapture(
  outcome: LedgerOutcome,
  _ctx: StepContext,
): Decision {
  if (outcome.kind === 'ok') return { kind: 'advance', to: 'COMPLETED' };
  if (outcome.kind === 'rejected') {
    // The money moved (a retry under another key committed first): never
    // compensate a transfer that is already settled.
    if (outcome.code === 'HOLD_ALREADY_CAPTURED') {
      return { kind: 'advance', to: 'COMPLETED' };
    }
    // Ledger closed the hold itself (expiry job, release): the money never
    // left the sender, there is nothing to release.
    if (outcome.code === 'HOLD_NOT_ACTIVE') {
      return { kind: 'advance', to: 'FAILED', reason: 'hold_expired' };
    }
    // Any other rejection rolled the capture back; the hold is still open.
    return {
      kind: 'advance',
      to: 'COMPENSATING',
      reason: CAPTURE_REJECTIONS[outcome.code] ?? 'ledger_rejected',
    };
  }
  // Unknown outcome: the capture may have committed. Keep asking with the
  // same key until ledger answers: it returns the stored success, or (once
  // the hold has expired) a final refusal. Never release here, never give
  // up on a deadline; the budget is the hold's own expiry, enforced by ledger.
  return retry(outcome);
}

/** Step: release the hold after a failure (compensation). */
export function decideRelease(
  outcome: LedgerOutcome,
  ctx: StepContext,
): Decision {
  const reason = ctx.compensationReason ?? 'internal_error';
  if (outcome.kind === 'ok') {
    return { kind: 'advance', to: 'FAILED', reason };
  }
  if (outcome.kind === 'rejected') {
    // The capture committed after all (e.g. its answer was lost). The money
    // moved, so this transfer is COMPLETED, not failed.
    if (outcome.code === 'HOLD_ALREADY_CAPTURED') {
      return { kind: 'advance', to: 'COMPLETED' };
    }
    // The hold never existed (the placement did not commit): done. But when
    // we compensate because the place-hold answer was never seen, a slow
    // request may still commit AFTER this release and strand the funds in an
    // ownerless hold until it expires. Keep asking (not counted as an
    // attempt) until that window (anchored on the last place-hold attempt) has passed.
    if (outcome.code === 'HOLD_NOT_FOUND') {
      const lastAttempt = ctx.lastHoldAttemptAt;
      if (
        isGiveUpReason(reason) &&
        lastAttempt &&
        ctx.now.getTime() < lastAttempt.getTime() + (ctx.holdSettleMs ?? 0)
      ) {
        return { kind: 'retry', countAttempt: false };
      }
      return { kind: 'advance', to: 'FAILED', reason };
    }
    // Anything else is unexpected; keep trying instead of guessing. Counted
    // as an attempt so it shows up and can be alerted on.
    return { kind: 'retry', countAttempt: true };
  }
  return retry(outcome);
}

/**
 * Step: confirm before capture (payments-local checks, ADR 0004).
 * A stale quote or an overrun deadline releases the hold instead.
 */
export function decideConfirm(input: {
  now: Date;
  deadlineAt: Date;
  quoteExpiresAt: Date | null;
}): Decision {
  if (input.now.getTime() >= input.deadlineAt.getTime()) {
    return {
      kind: 'advance',
      to: 'COMPENSATING',
      reason: 'deadline_exceeded',
    };
  }
  if (
    input.quoteExpiresAt !== null &&
    input.now.getTime() >= input.quoteExpiresAt.getTime()
  ) {
    return { kind: 'advance', to: 'COMPENSATING', reason: 'quote_expired' };
  }
  return { kind: 'advance', to: 'CAPTURING' };
}

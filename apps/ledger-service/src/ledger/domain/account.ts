import { Currency } from './currencies';
import { DomainError } from './errors';
import { AccountKind, EventOf, PostingReason } from './events';
import { MAX_BALANCE_MINOR } from './money';

/**
 * Account aggregate: decision functions.
 *
 * Each function takes the current state (loaded and row-locked by the write
 * path) plus the command data, checks the business rules and returns the
 * events to append. They never mutate state and never touch the database;
 * the new state is obtained by applying the returned events (reducer.ts), so
 * the write path and a replay from the event log share one code path.
 */

export type AccountStatus = 'active' | 'blocked';

export interface AccountState {
  accountId: string;
  kind: AccountKind;
  currency: Currency;
  ownerId: string | null;
  status: AccountStatus;
  /** Sum of all postings (settled money). */
  postedMinor: bigint;
  /** Sum of active holds (reserved, not yet moved) = sum of `activeHolds`. */
  heldMinor: bigint;
  /**
   * Open holds of this account by hold id. Part of the stream state (not a
   * separate argument) so a hold can be closed at most once: closing removes
   * it, and the reducer rejects closing an unknown/closed hold even on replay.
   * The write path loads them with the account row (few per account).
   */
  activeHolds: ReadonlyMap<string, ActiveHold>;
  /** Number of events in the stream (= version of the last event). */
  version: number;
}

/** A reservation that is still open (placed, not yet captured/released/expired). */
export interface ActiveHold {
  amountMinor: bigint;
  expiresAt: Date;
  reference: string;
}

/** What the owner can spend right now: posted minus reserved. */
export function availableMinor(state: AccountState): bigint {
  return state.postedMinor - state.heldMinor;
}

function assertAmount(amount: bigint): void {
  if (amount <= 0n) {
    throw new DomainError('INVALID_AMOUNT', 'Amount must be positive');
  }
  if (amount > MAX_BALANCE_MINOR) {
    throw new DomainError('INVALID_AMOUNT', 'Amount exceeds the limit');
  }
}

function assertActive(state: AccountState): void {
  if (state.status !== 'active') {
    throw new DomainError('ACCOUNT_BLOCKED', 'Account is blocked');
  }
}

function assertUserAccount(state: AccountState): void {
  if (state.kind !== 'user') {
    throw new DomainError(
      'INVALID_ACCOUNT_KIND',
      `Operation is only allowed on user accounts, not ${state.kind}`,
    );
  }
}

/**
 * User accounts can never spend more than is available (holds included).
 * System accounts (`external`, `fx`) are the other side of money entering
 * or leaving the system and are allowed to go negative.
 */
function assertCanSpend(state: AccountState, amount: bigint): void {
  if (state.kind === 'user' && availableMinor(state) < amount) {
    throw new DomainError('INSUFFICIENT_FUNDS', 'Insufficient funds');
  }
}

function assertCanReceive(state: AccountState, amount: bigint): void {
  if (state.kind === 'user' && state.postedMinor + amount > MAX_BALANCE_MINOR) {
    throw new DomainError(
      'BALANCE_LIMIT_EXCEEDED',
      'Balance would exceed the account limit',
    );
  }
}

function activeHold(state: AccountState, holdId: string): ActiveHold {
  const hold = state.activeHolds.get(holdId);
  if (!hold) {
    // Unknown, already closed or belonging to another account: all the same
    // to the caller, and none of them may move money.
    throw new DomainError(
      'HOLD_NOT_ACTIVE',
      'Hold is not active on this account',
    );
  }
  return hold;
}

export function openAccount(input: {
  accountId: string;
  kind: AccountKind;
  currency: Currency;
  ownerId: string | null;
}): EventOf<'AccountOpened'> {
  // A user account always has an owner; a system account never has one.
  if ((input.kind === 'user') !== (input.ownerId !== null)) {
    throw new DomainError(
      'INVALID_ACCOUNT_KIND',
      'User accounts need an owner, system accounts must not have one',
    );
  }
  return { type: 'AccountOpened', payload: { ...input } };
}

/** Mock bank rail: money arrives into a user wallet. */
export function deposit(
  state: AccountState,
  entryId: string,
  amount: bigint,
): EventOf<'MoneyDeposited'> {
  assertUserAccount(state);
  assertAmount(amount);
  assertActive(state);
  assertCanReceive(state, amount);
  return {
    type: 'MoneyDeposited',
    payload: {
      entryId,
      amountMinor: amount.toString(),
      currency: state.currency,
    },
  };
}

/** Mock bank rail: money leaves a user wallet. */
export function withdraw(
  state: AccountState,
  entryId: string,
  amount: bigint,
): EventOf<'MoneyWithdrawn'> {
  assertUserAccount(state);
  assertAmount(amount);
  assertActive(state);
  assertCanSpend(state, amount);
  return {
    type: 'MoneyWithdrawn',
    payload: {
      entryId,
      amountMinor: amount.toString(),
      currency: state.currency,
    },
  };
}

export function credit(
  state: AccountState,
  entryId: string,
  amount: bigint,
  reason: PostingReason,
  counterpartyAccountId?: string,
): EventOf<'AccountCredited'> {
  assertAmount(amount);
  // A blocked receiver rejects incoming money; the saga then compensates.
  assertActive(state);
  assertCanReceive(state, amount);
  return {
    type: 'AccountCredited',
    payload: {
      entryId,
      amountMinor: amount.toString(),
      currency: state.currency,
      reason,
      ...(counterpartyAccountId ? { counterpartyAccountId } : {}),
    },
  };
}

export function debit(
  state: AccountState,
  entryId: string,
  amount: bigint,
  reason: PostingReason,
  counterpartyAccountId?: string,
): EventOf<'AccountDebited'> {
  assertAmount(amount);
  assertActive(state);
  assertCanSpend(state, amount);
  return {
    type: 'AccountDebited',
    payload: {
      entryId,
      amountMinor: amount.toString(),
      currency: state.currency,
      reason,
      ...(counterpartyAccountId ? { counterpartyAccountId } : {}),
    },
  };
}

export function placeHold(
  state: AccountState,
  input: { holdId: string; amount: bigint; expiresAt: Date; reference: string },
  now: Date,
): EventOf<'HoldPlaced'> {
  assertUserAccount(state);
  assertAmount(input.amount);
  assertActive(state);
  if (input.expiresAt.getTime() <= now.getTime()) {
    throw new DomainError(
      'INVALID_HOLD_EXPIRY',
      'Hold expiry must be in the future',
    );
  }
  if (state.activeHolds.has(input.holdId)) {
    throw new DomainError('HOLD_NOT_ACTIVE', 'Hold id is already in use');
  }
  assertCanSpend(state, input.amount);
  return {
    type: 'HoldPlaced',
    payload: {
      holdId: input.holdId,
      amountMinor: input.amount.toString(),
      expiresAt: input.expiresAt.toISOString(),
      reference: input.reference,
    },
  };
}

/**
 * Compensation step: gives reserved money back. Deliberately allowed on a
 * blocked account, since releasing only increases what the owner has.
 */
export function releaseHold(
  state: AccountState,
  holdId: string,
  reason: string,
): EventOf<'HoldReleased'> {
  const hold = activeHold(state, holdId);
  return {
    type: 'HoldReleased',
    payload: { holdId, amountMinor: hold.amountMinor.toString(), reason },
  };
}

/** Background job: a hold whose saga never finished frees the money. */
export function expireHold(
  state: AccountState,
  holdId: string,
  now: Date,
): EventOf<'HoldExpired'> {
  const hold = activeHold(state, holdId);
  if (hold.expiresAt.getTime() > now.getTime()) {
    throw new DomainError('HOLD_NOT_EXPIRED', 'Hold has not expired yet');
  }
  return {
    type: 'HoldExpired',
    payload: { holdId, amountMinor: hold.amountMinor.toString() },
  };
}

/**
 * Settles a hold: exactly the reserved amount is debited for real. No
 * available-funds check is needed: the money was reserved when the hold was
 * placed. The counterparty credit(s) must be appended in the same entry.
 *
 * Capture is allowed after `expiresAt` as long as the expiry job has not
 * closed the hold yet: whoever takes the account lock first wins, and the
 * loser gets HOLD_NOT_ACTIVE, which the saga must treat as terminal for this
 * step (never retry it forever).
 */
export function captureHold(
  state: AccountState,
  holdId: string,
  entryId: string,
): EventOf<'HoldCaptured'> {
  const hold = activeHold(state, holdId);
  assertActive(state);
  return {
    type: 'HoldCaptured',
    payload: {
      holdId,
      entryId,
      amountMinor: hold.amountMinor.toString(),
      currency: state.currency,
    },
  };
}

export function blockAccount(
  state: AccountState,
  reason: string,
): EventOf<'AccountBlocked'> {
  assertUserAccount(state);
  if (state.status === 'blocked') {
    throw new DomainError('ACCOUNT_BLOCKED', 'Account is already blocked');
  }
  return { type: 'AccountBlocked', payload: { reason } };
}

export function unblockAccount(
  state: AccountState,
  reason: string,
): EventOf<'AccountUnblocked'> {
  assertUserAccount(state);
  if (state.status === 'active') {
    throw new DomainError('ACCOUNT_NOT_BLOCKED', 'Account is not blocked');
  }
  return { type: 'AccountUnblocked', payload: { reason } };
}

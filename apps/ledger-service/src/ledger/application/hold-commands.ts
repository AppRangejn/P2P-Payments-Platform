import {
  AccountState,
  captureHold,
  convertMinor,
  credit,
  Currency,
  debit,
  DomainError,
  expireHold,
  formatMinor,
  payloadAmount,
  placeHold,
  releaseHold,
} from '../domain';
import { HoldStatus, UnitOfWork } from './unit-of-work';

/**
 * Decisions behind the internal hold API used by the transfer saga
 * (ADR 0004). Pure functions over a UnitOfWork: they run inside the locked
 * transaction of LedgerStore.execute and can be unit-tested without a DB.
 *
 * `actorUserId` is the user the saga acts for (service token `act.sub`).
 * Ledger, not payments, decides whether that user may touch the account.
 */

export interface HoldView {
  holdId: string;
  accountId: string;
  status: HoldStatus;
  amount: string;
  currency: Currency;
}

function userAccountOf(
  uow: UnitOfWork,
  accountId: string,
  actorUserId: string,
): AccountState {
  const account = uow.get(accountId);
  // Unknown, system or someone else's account: the same 404 (no enumeration).
  if (!account || account.kind !== 'user' || account.ownerId !== actorUserId) {
    throw new DomainError('ACCOUNT_NOT_FOUND', 'Account not found');
  }
  return account;
}

export function decidePlaceHold(
  uow: UnitOfWork,
  input: {
    actorUserId: string;
    holdId: string;
    accountId: string;
    currency: Currency;
    amountMinor: bigint;
    expiresAt: Date;
    reference: string;
    now: Date;
  },
): HoldView {
  const account = userAccountOf(uow, input.accountId, input.actorUserId);
  if (uow.holdRecord(input.holdId)) {
    // Hold ids are global; a retry must reuse its Idempotency-Key instead.
    throw new DomainError('HOLD_ALREADY_EXISTS', 'Hold id is already used');
  }
  if (account.currency !== input.currency) {
    throw new DomainError(
      'CURRENCY_MISMATCH',
      `Account currency is ${account.currency}`,
    );
  }
  uow.append(
    input.accountId,
    placeHold(
      account,
      {
        holdId: input.holdId,
        amount: input.amountMinor,
        expiresAt: input.expiresAt,
        reference: input.reference,
      },
      input.now,
    ),
  );
  return {
    holdId: input.holdId,
    accountId: input.accountId,
    status: 'active',
    amount: formatMinor(input.amountMinor, account.currency),
    currency: account.currency,
  };
}

/** Resolves a hold the actor may operate on; 404 for unknown or foreign. */
function ownHold(
  uow: UnitOfWork,
  holdId: string,
  actorUserId: string,
): { account: AccountState; status: HoldStatus } {
  const record = uow.holdRecord(holdId);
  if (!record) throw new DomainError('HOLD_NOT_FOUND', 'Hold not found');
  const account = uow.get(record.accountId);
  if (!account || account.ownerId !== actorUserId) {
    throw new DomainError('HOLD_NOT_FOUND', 'Hold not found');
  }
  return { account, status: record.status };
}

/**
 * Compensation (ADR 0004). Idempotent by outcome, not only by key: a hold
 * that is already released or expired gives 200 with its final status, so a
 * saga retrying with a new key cannot get stuck. A captured hold is a 409:
 * reporting "released" there would make the saga believe money came back.
 */
export function decideReleaseHold(
  uow: UnitOfWork,
  input: { actorUserId: string; holdId: string; reason: string },
): { holdId: string; status: HoldStatus } {
  const { account, status } = ownHold(uow, input.holdId, input.actorUserId);
  if (status === 'captured') {
    throw new DomainError(
      'HOLD_ALREADY_CAPTURED',
      'Hold was captured; money was not returned',
    );
  }
  if (status !== 'active') return { holdId: input.holdId, status };
  uow.append(
    account.accountId,
    releaseHold(account, input.holdId, input.reason),
  );
  return { holdId: input.holdId, status: 'released' };
}

export interface ExpireHoldView {
  holdId: string;
  /** What the job did; `status` is the hold's status after the command. */
  outcome: 'expired' | 'already_closed' | 'not_due';
  status: HoldStatus;
}

/**
 * Background hold-expiry (spec §4.2 holds; the safety net for money held by
 * a saga that never finished). System command, so no owner check: it only
 * ever frees money, never moves it.
 *
 * The candidate list was read without locks, so everything is re-decided
 * here under the account lock: a hold that was captured or released
 * meanwhile, or is not due by the given clock, is a no-op, never an error.
 * This is what makes a race with capture/release safe: whoever takes the
 * account lock first wins, and capture refuses a hold past its deadline
 * (HOLD_EXPIRED) even if this job has not reached it yet.
 */
export function decideExpireHold(
  uow: UnitOfWork,
  input: { holdId: string; now: Date },
): ExpireHoldView {
  const record = uow.holdRecord(input.holdId);
  if (!record) throw new DomainError('HOLD_NOT_FOUND', 'Hold not found');
  if (record.status !== 'active') {
    return {
      holdId: input.holdId,
      outcome: 'already_closed',
      status: record.status,
    };
  }
  const account = uow.require(record.accountId);
  const open = account.activeHolds.get(input.holdId);
  if (!open) {
    // Row says active, stream state has no such hold: the projections
    // disagree. Never guess with money; fail loudly so it is logged/counted.
    throw new DomainError(
      'INVALID_EVENT_SEQUENCE',
      'Active hold row has no open hold in the account state',
    );
  }
  if (open.expiresAt.getTime() > input.now.getTime()) {
    return { holdId: input.holdId, outcome: 'not_due', status: 'active' };
  }
  uow.append(account.accountId, expireHold(account, input.holdId, input.now));
  return { holdId: input.holdId, outcome: 'expired', status: 'expired' };
}

export interface CaptureInput {
  actorUserId: string;
  holdId: string;
  entryId: string;
  recipientId: string;
  /**
   * Cross-currency only: what the recipient gets and the rate it was priced
   * at by payments (FX lives there, ADR 0004). Ledger does not choose the
   * rate; it checks that amount = convertMinor(held amount, rate).
   */
  credit?: { amountMinor: bigint; currency: Currency; rate: string };
  now: Date;
  /** fx:<CUR> shard accounts (sender currency, recipient currency). */
  fxSenderSideId?: string;
  fxRecipientSideId?: string;
}

export interface CaptureView {
  holdId: string;
  status: 'captured';
  entryId: string;
  debited: { accountId: string; amount: string; currency: Currency };
  credited: { accountId: string; amount: string; currency: Currency };
}

/**
 * Settles a hold as a transfer in ONE journal entry (ADR 0004: no "debited
 * but not credited" state can exist):
 *
 *   same currency:  sender -a A, recipient +a A
 *   cross currency: sender -a A, fx:A +a A, fx:B -b B, recipient +b B
 *
 * Every currency sums to zero, which the double-entry gate re-checks before
 * anything is written. Any rejection (blocked recipient, wrong currency)
 * throws before persistence, so the hold stays active and the saga can
 * release it.
 */
export function decideCaptureTransfer(
  uow: UnitOfWork,
  input: CaptureInput,
): CaptureView {
  const { account: sender, status } = ownHold(
    uow,
    input.holdId,
    input.actorUserId,
  );
  if (status === 'captured') {
    throw new DomainError('HOLD_ALREADY_CAPTURED', 'Hold is already captured');
  }
  if (input.recipientId === sender.accountId) {
    throw new DomainError(
      'SAME_ACCOUNT',
      'Cannot transfer to the same account',
    );
  }
  const recipient = uow.get(input.recipientId);
  if (!recipient || recipient.kind !== 'user') {
    throw new DomainError('ACCOUNT_NOT_FOUND', 'Recipient account not found');
  }

  // Past its deadline a hold can no longer be captured, even before the
  // expiry job has closed it: "expired" means the same in ledger and
  // payments, and a late retry of an abandoned saga cannot move money after
  // the user was told the transfer failed. The saga releases it instead.
  const open = sender.activeHolds.get(input.holdId);
  if (open && open.expiresAt.getTime() <= input.now.getTime()) {
    throw new DomainError('HOLD_EXPIRED', 'Hold has expired');
  }

  // Not-active holds (released/expired) fail here with HOLD_NOT_ACTIVE,
  // which the saga treats as terminal (ADR 0004).
  const captured = captureHold(sender, input.holdId, input.entryId);
  const debitedMinor = payloadAmount(captured.payload.amountMinor);
  const cross = input.credit !== undefined;
  const creditCurrency = input.credit?.currency ?? sender.currency;
  const creditedMinor = input.credit?.amountMinor ?? debitedMinor;

  if (recipient.currency !== creditCurrency) {
    throw new DomainError(
      'CURRENCY_MISMATCH',
      `Recipient account currency is ${recipient.currency}`,
    );
  }
  if (cross && creditCurrency === sender.currency) {
    throw new DomainError(
      'CURRENCY_MISMATCH',
      'A converted credit needs a different currency than the hold',
    );
  }
  if (input.credit) {
    // Payments prices the transfer; ledger only checks that the credit is
    // what the stated rate gives under the one rounding rule. A unit or rate
    // bug in the caller would otherwise mint money in the target currency
    // that no zero-sum check can see (the fx account just goes negative).
    const expected = convertMinor(
      debitedMinor,
      sender.currency,
      input.credit.currency,
      input.credit.rate,
    );
    if (expected !== input.credit.amountMinor) {
      throw new DomainError(
        'FX_AMOUNT_MISMATCH',
        `Credit does not match the rate (expected ${formatMinor(expected, input.credit.currency)})`,
      );
    }
  }

  uow.append(sender.accountId, captured);
  if (cross) {
    const fxIn = uow.require(input.fxSenderSideId as string);
    const fxOut = uow.require(input.fxRecipientSideId as string);
    if (
      fxIn.currency !== sender.currency ||
      fxOut.currency !== creditCurrency
    ) {
      // Wrong shard wiring is a bug in the caller, not a client error.
      throw new Error('FX accounts do not match the transfer currencies');
    }
    uow.append(
      fxIn.accountId,
      credit(fxIn, input.entryId, debitedMinor, 'fx', sender.accountId),
    );
    uow.append(
      fxOut.accountId,
      debit(fxOut, input.entryId, creditedMinor, 'fx', recipient.accountId),
    );
  }
  uow.append(
    recipient.accountId,
    credit(
      recipient,
      input.entryId,
      creditedMinor,
      'transfer',
      sender.accountId,
    ),
  );

  return {
    holdId: input.holdId,
    status: 'captured',
    entryId: input.entryId,
    debited: {
      accountId: sender.accountId,
      amount: formatMinor(debitedMinor, sender.currency),
      currency: sender.currency,
    },
    credited: {
      accountId: recipient.accountId,
      amount: formatMinor(creditedMinor, creditCurrency),
      currency: creditCurrency,
    },
  };
}

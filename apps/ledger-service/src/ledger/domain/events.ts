import { Currency } from './currencies';
import { DomainError } from './errors';
import { isCanonicalMinor } from './money';

/**
 * Internal event catalogue of the ledger (ADR 0003). One stream per account;
 * events are stored append-only and never rewritten. A change of a payload's
 * shape bumps the type's schema version and adds an upcaster (upcasters.ts).
 *
 * Amounts in payloads are minor-unit integer strings (JSON has no bigint) and
 * are always positive: the direction is given by the event type.
 */
export const CURRENT_SCHEMA_VERSION = {
  AccountOpened: 1,
  AccountBlocked: 1,
  AccountUnblocked: 1,
  MoneyDeposited: 1,
  MoneyWithdrawn: 1,
  AccountCredited: 1,
  AccountDebited: 1,
  HoldPlaced: 1,
  HoldReleased: 1,
  HoldExpired: 1,
  HoldCaptured: 1,
} as const;

export type LedgerEventType = keyof typeof CURRENT_SCHEMA_VERSION;

/** `user` = customer wallet; `external` = outside world (mock bank rails); `fx` = conversion pool. */
export type AccountKind = 'user' | 'external' | 'fx';

export type PostingReason =
  'deposit' | 'withdrawal' | 'transfer' | 'fx' | 'opening_balance';

interface PostingFields {
  entryId: string;
  amountMinor: string;
  currency: Currency;
}

export interface EventPayloads {
  AccountOpened: {
    accountId: string;
    kind: AccountKind;
    currency: Currency;
    ownerId: string | null;
  };
  AccountBlocked: { reason: string };
  AccountUnblocked: { reason: string };
  /** Mock bank rail: money enters the wallet from `external:<CUR>`. */
  MoneyDeposited: PostingFields;
  /** Mock bank rail: money leaves the wallet to `external:<CUR>`. */
  MoneyWithdrawn: PostingFields;
  /** Other side of a deposit/withdrawal, transfer or FX leg. */
  AccountCredited: PostingFields & {
    reason: PostingReason;
    counterpartyAccountId?: string;
  };
  AccountDebited: PostingFields & {
    reason: PostingReason;
    counterpartyAccountId?: string;
  };
  /** Reserves money: lowers available, not posted (no posting). */
  HoldPlaced: {
    holdId: string;
    amountMinor: string;
    expiresAt: string;
    reference: string;
  };
  HoldReleased: { holdId: string; amountMinor: string; reason: string };
  HoldExpired: { holdId: string; amountMinor: string };
  /** Closes the hold AND debits the account (it is a posting of its entry). */
  HoldCaptured: PostingFields & { holdId: string };
}

export type LedgerEvent = {
  [K in LedgerEventType]: { type: K; payload: EventPayloads[K] };
}[LedgerEventType];

export type EventOf<K extends LedgerEventType> = Extract<
  LedgerEvent,
  { type: K }
>;

/**
 * Reads an amount from an event payload. Payload amounts are non-negative
 * integer strings written by this service; anything else means a bug or
 * corrupted data, so it is an invariant violation, not a client error.
 */
export function payloadAmount(value: string): bigint {
  if (!isCanonicalMinor(value) || value.startsWith('-')) {
    throw new DomainError(
      'INVALID_EVENT_SEQUENCE',
      `Malformed amount in event payload: ${JSON.stringify(value)}`,
    );
  }
  return BigInt(value);
}

/** Signed effect of an event on the posted balance, if it is a posting. */
export interface PostingEffect {
  entryId: string;
  currency: Currency;
  /** Signed: credit > 0, debit < 0. */
  amountMinor: bigint;
}

export function postingOf(event: LedgerEvent): PostingEffect | null {
  switch (event.type) {
    case 'MoneyDeposited':
    case 'AccountCredited':
      return {
        entryId: event.payload.entryId,
        currency: event.payload.currency,
        amountMinor: payloadAmount(event.payload.amountMinor),
      };
    case 'MoneyWithdrawn':
    case 'AccountDebited':
    case 'HoldCaptured':
      return {
        entryId: event.payload.entryId,
        currency: event.payload.currency,
        amountMinor: -payloadAmount(event.payload.amountMinor),
      };
    default:
      return null;
  }
}

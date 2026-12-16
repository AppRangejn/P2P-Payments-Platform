/**
 * Business-rule failures of the ledger domain. The HTTP layer maps codes to
 * status codes; the domain itself knows nothing about HTTP.
 *
 * Two groups:
 * - rejections of a valid request (insufficient funds, blocked account, ...)
 *   → 4xx for the caller;
 * - invariant violations (UNBALANCED_ENTRY, INVALID_EVENT_SEQUENCE,
 *   UNKNOWN_EVENT_*) mean a bug or corrupted data → 500 and an alert; the
 *   transaction is rolled back so nothing is persisted.
 */
export type DomainErrorCode =
  | 'INVALID_AMOUNT'
  | 'UNSUPPORTED_CURRENCY'
  | 'CURRENCY_MISMATCH'
  | 'INSUFFICIENT_FUNDS'
  | 'ACCOUNT_BLOCKED'
  | 'ACCOUNT_NOT_BLOCKED'
  | 'BALANCE_LIMIT_EXCEEDED'
  | 'INVALID_ACCOUNT_KIND'
  | 'HOLD_NOT_ACTIVE'
  | 'HOLD_NOT_FOUND'
  | 'HOLD_ALREADY_EXISTS'
  | 'HOLD_ALREADY_CAPTURED'
  | 'HOLD_EXPIRED'
  | 'FX_AMOUNT_MISMATCH'
  | 'ACCOUNT_NOT_FOUND'
  | 'SAME_ACCOUNT'
  | 'HOLD_NOT_EXPIRED'
  | 'INVALID_HOLD_EXPIRY'
  | 'UNBALANCED_ENTRY'
  | 'INVALID_EVENT_SEQUENCE'
  | 'UNKNOWN_EVENT_TYPE'
  | 'UNKNOWN_EVENT_VERSION';

export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

/** Codes that indicate a bug / corrupted data rather than a rejected request. */
export const INVARIANT_VIOLATIONS: ReadonlySet<DomainErrorCode> = new Set([
  'UNBALANCED_ENTRY',
  'INVALID_EVENT_SEQUENCE',
  'UNKNOWN_EVENT_TYPE',
  'UNKNOWN_EVENT_VERSION',
]);

import { Currency } from './currencies';
import { DomainError } from './errors';
import { LedgerEvent, postingOf } from './events';

/** An event about to be appended to the stream of `accountId`. */
export interface PendingEvent {
  accountId: string;
  event: LedgerEvent;
}

export interface Posting {
  accountId: string;
  currency: string;
  amountMinor: bigint;
}

function unbalanced(entryId: string, message: string): DomainError {
  return new DomainError(
    'UNBALANCED_ENTRY',
    `Journal entry ${entryId}: ${message}`,
  );
}

/**
 * Double-entry gate, called by the write path right before commit.
 *
 * Postings are derived from the very events that are going to be stored (not
 * from a separate description of the operation), so the check covers exactly
 * what is persisted. Rules:
 * - at least two postings on at least two different accounts;
 * - every posting belongs to this entry and is non-zero;
 * - every posting is in the currency of the account it lands on (checked
 *   against `currencyOf`, the loaded account, not against the payload alone);
 * - the signed sum is zero for every currency separately (a cross-currency
 *   transfer balances through the `fx:<CUR>` accounts, never across currencies).
 *
 * Returns the postings for the `postings` projection.
 */
export function assertEntryBalanced(
  entryId: string,
  events: PendingEvent[],
  currencyOf: (accountId: string) => Currency | undefined,
): Posting[] {
  const postings: Posting[] = [];
  for (const { accountId, event } of events) {
    const effect = postingOf(event);
    if (!effect) continue;
    if (effect.entryId !== entryId) {
      throw unbalanced(entryId, `posting belongs to entry ${effect.entryId}`);
    }
    if (currencyOf(accountId) !== effect.currency) {
      throw unbalanced(
        entryId,
        `${effect.currency} posting on an account in ${currencyOf(accountId) ?? 'unknown currency'}`,
      );
    }
    if (effect.amountMinor === 0n) {
      throw unbalanced(entryId, 'zero-amount posting');
    }
    postings.push({
      accountId,
      currency: effect.currency,
      amountMinor: effect.amountMinor,
    });
  }

  if (postings.length < 2) {
    throw unbalanced(entryId, 'needs at least two postings');
  }
  if (new Set(postings.map((p) => p.accountId)).size < 2) {
    throw unbalanced(entryId, 'needs at least two different accounts');
  }

  const sums = new Map<string, bigint>();
  for (const p of postings) {
    sums.set(p.currency, (sums.get(p.currency) ?? 0n) + p.amountMinor);
  }
  for (const [currency, sum] of sums) {
    if (sum !== 0n) {
      throw unbalanced(entryId, `${currency} postings sum to ${sum}, not 0`);
    }
  }
  return postings;
}

import { AccountState, ActiveHold, availableMinor } from './account';
import { DomainError } from './errors';
import { LedgerEvent, payloadAmount, postingOf } from './events';

function corrupt(message: string): DomainError {
  return new DomainError('INVALID_EVENT_SEQUENCE', message);
}

/**
 * The one and only projection function of an account stream.
 *
 * Used by the write path (to compute the new `account_balances` row from the
 * events it is about to append) and by reconciliation (full replay of the
 * event log). Because both use this function, "rebuilt from events" and
 * "materialised projection" can only differ if the stored data diverged.
 *
 * Besides folding events it enforces the invariants that must hold after
 * EVERY event, no matter how the event was decided:
 * - the stream starts with exactly one `AccountOpened`;
 * - postings are in the account's currency;
 * - a hold is placed once and closed (captured/released/expired) at most once,
 *   for exactly its reserved amount;
 * - a user account never has negative available money (posted − held ≥ 0).
 *   This is the backstop if a caller decides several events for one account
 *   from a stale state: the second debit is rejected here, before commit.
 */
export function applyEvent(
  state: AccountState | undefined,
  event: LedgerEvent,
): AccountState {
  if (event.type === 'AccountOpened') {
    if (state) throw corrupt('Account opened twice');
    const p = event.payload;
    return {
      accountId: p.accountId,
      kind: p.kind,
      currency: p.currency,
      ownerId: p.ownerId,
      status: 'active',
      postedMinor: 0n,
      heldMinor: 0n,
      activeHolds: new Map(),
      version: 1,
    };
  }
  if (!state) throw corrupt(`${event.type} before AccountOpened`);

  const next: AccountState = { ...state, version: state.version + 1 };

  switch (event.type) {
    case 'AccountBlocked':
      next.status = 'blocked';
      break;
    case 'AccountUnblocked':
      next.status = 'active';
      break;
    case 'MoneyDeposited':
    case 'MoneyWithdrawn':
    case 'AccountCredited':
    case 'AccountDebited':
      break; // posting handled below
    case 'HoldPlaced': {
      const { holdId, amountMinor, expiresAt, reference } = event.payload;
      if (state.activeHolds.has(holdId)) {
        throw corrupt(`Hold ${holdId} placed twice`);
      }
      const amount = payloadAmount(amountMinor);
      const holds = new Map(state.activeHolds);
      holds.set(holdId, {
        amountMinor: amount,
        expiresAt: new Date(expiresAt),
        reference,
      });
      next.activeHolds = holds;
      next.heldMinor += amount;
      break;
    }
    case 'HoldReleased':
    case 'HoldExpired':
    case 'HoldCaptured': {
      const { holdId } = event.payload;
      const hold: ActiveHold | undefined = state.activeHolds.get(holdId);
      if (!hold) {
        throw corrupt(`${event.type} for unknown or closed hold ${holdId}`);
      }
      if (payloadAmount(event.payload.amountMinor) !== hold.amountMinor) {
        throw corrupt(`${event.type} amount differs from hold ${holdId}`);
      }
      const holds = new Map(state.activeHolds);
      holds.delete(holdId);
      next.activeHolds = holds;
      // Capture additionally debits `postedMinor` below (it is a posting).
      next.heldMinor -= hold.amountMinor;
      break;
    }
    default: {
      // Exhaustiveness: a new event type must be handled here explicitly.
      const unknown: never = event;
      throw new DomainError(
        'UNKNOWN_EVENT_TYPE',
        `Unknown event type ${(unknown as { type: string }).type}`,
      );
    }
  }

  const posting = postingOf(event);
  if (posting) {
    if (posting.currency !== state.currency) {
      throw corrupt(
        `${event.type} in ${posting.currency} on a ${state.currency} account`,
      );
    }
    next.postedMinor += posting.amountMinor;
  }

  if (next.kind === 'user' && availableMinor(next) < 0n) {
    throw corrupt(`${event.type} overdraws user account ${next.accountId}`);
  }
  return next;
}

/** Rebuilds an account from its full stream (oldest first). */
export function replay(
  events: Iterable<LedgerEvent>,
): AccountState | undefined {
  let state: AccountState | undefined;
  for (const event of events) {
    state = applyEvent(state, event);
  }
  return state;
}

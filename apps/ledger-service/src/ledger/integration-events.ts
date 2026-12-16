import { AccountState, LedgerEvent } from './domain';

/**
 * Integration events published by the ledger (via the transactional outbox,
 * ADR 0001). They are the public contract for other services and are
 * versioned independently of the internal event store: a breaking change
 * means a new type version and, for consumers, a new topic (`*.v2`).
 *
 * Amounts are minor-unit integer strings plus currency (never JS numbers).
 */
export const LEDGER_TOPIC = 'ledger.events.v1';

export interface BalanceChangedV1 {
  accountId: string;
  ownerId: string;
  currency: string;
  postedMinor: string;
  heldMinor: string;
  availableMinor: string;
  /** Stream version after the change: consumers drop older/duplicate updates. */
  streamVersion: number;
  causes: Array<{
    type: LedgerEvent['type'];
    entryId?: string;
    holdId?: string;
    amountMinor?: string;
  }>;
}

export interface OutboxMessage {
  eventId: string;
  topic: string;
  /** Kafka key: account id, so all updates of one account stay ordered. */
  key: string;
  type: string;
  schemaVersion: number;
  payload: unknown;
}

/** One `BalanceChanged` per touched user account (system accounts are internal). */
export function balanceChanged(
  eventId: string,
  state: AccountState,
  causes: LedgerEvent[],
): OutboxMessage | null {
  if (state.kind !== 'user' || !state.ownerId) return null;
  const payload: BalanceChangedV1 = {
    accountId: state.accountId,
    ownerId: state.ownerId,
    currency: state.currency,
    postedMinor: state.postedMinor.toString(),
    heldMinor: state.heldMinor.toString(),
    availableMinor: (state.postedMinor - state.heldMinor).toString(),
    streamVersion: state.version,
    causes: causes.map((event) => {
      const p = event.payload as Record<string, unknown>;
      return {
        type: event.type,
        ...(typeof p.entryId === 'string' ? { entryId: p.entryId } : {}),
        ...(typeof p.holdId === 'string' ? { holdId: p.holdId } : {}),
        ...(typeof p.amountMinor === 'string'
          ? { amountMinor: p.amountMinor }
          : {}),
      };
    }),
  };
  return {
    eventId,
    topic: LEDGER_TOPIC,
    key: state.accountId,
    type: 'BalanceChanged',
    schemaVersion: 1,
    payload,
  };
}

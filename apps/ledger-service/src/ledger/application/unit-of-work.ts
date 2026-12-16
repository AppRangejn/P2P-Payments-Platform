import {
  AccountState,
  applyEvent,
  assertEntryBalanced,
  LedgerEvent,
  PendingEvent,
  postingOf,
} from '../domain';

export interface AppendedEvent extends PendingEvent {
  /** Version of the event in its account stream. */
  streamVersion: number;
}

export interface PostingRow {
  /** Index into `UnitOfWork.appended`. */
  eventIndex: number;
  entryId: string;
  accountId: string;
  currency: string;
  amountMinor: bigint;
}

export interface TouchedAccount {
  state: AccountState;
  /** Stream version when the account was loaded (optimistic guard on write). */
  expectedVersion: number;
}

export type HoldStatus = 'active' | 'released' | 'expired' | 'captured';

/** A hold as stored, in any status (closed holds are not in account state). */
export interface HoldRecord {
  holdId: string;
  accountId: string;
  status: HoldStatus;
}

/**
 * In-memory unit of work of one ledger command (one DB transaction).
 *
 * Holds the locked account states and the events decided so far. Every
 * appended event is applied immediately through the reducer, so the next
 * decision on the same account sees the updated state (no two debits from
 * one stale balance), and the reducer's invariants run before anything is
 * written. Pure: the persistence layer (LedgerStore) and in-memory test
 * doubles both drive this same class.
 */
export class UnitOfWork {
  private readonly states = new Map<string, AccountState>();
  private readonly loadedVersions = new Map<string, number>();
  readonly appended: AppendedEvent[] = [];
  private readonly holdRecords = new Map<string, HoldRecord>();

  /**
   * @param holds records of the holds the command asked for, read after the
   *   account locks were taken (hold rows change only under their account's
   *   lock, so they are consistent with `states`).
   */
  constructor(
    states: Iterable<AccountState>,
    holds: Iterable<HoldRecord> = [],
  ) {
    for (const hold of holds) this.holdRecords.set(hold.holdId, hold);
    for (const state of states) {
      this.states.set(state.accountId, state);
      this.loadedVersions.set(state.accountId, state.version);
    }
  }

  /** Current state of a locked account, or undefined if it was not found. */
  get(accountId: string): AccountState | undefined {
    return this.states.get(accountId);
  }

  /** Stored record of a hold the command declared, in any status. */
  holdRecord(holdId: string): HoldRecord | undefined {
    return this.holdRecords.get(holdId);
  }

  require(accountId: string): AccountState {
    const state = this.states.get(accountId);
    if (!state) {
      // Programming error: the command did not lock this account.
      throw new Error(`Account ${accountId} is not part of this unit of work`);
    }
    return state;
  }

  append(accountId: string, event: LedgerEvent): AccountState {
    const next = applyEvent(this.require(accountId), event);
    this.states.set(accountId, next);
    this.appended.push({ accountId, event, streamVersion: next.version });
    return next;
  }

  touched(): TouchedAccount[] {
    const ids = new Set(this.appended.map((e) => e.accountId));
    return [...ids].map((id) => ({
      state: this.require(id),
      expectedVersion: this.loadedVersions.get(id) as number,
    }));
  }

  /**
   * Runs the double-entry gate for every journal entry of this unit and
   * returns the posting rows to store. Throws UNBALANCED_ENTRY otherwise.
   */
  postings(): PostingRow[] {
    const rows: PostingRow[] = [];
    const byEntry = new Map<string, PendingEvent[]>();
    this.appended.forEach((appended, eventIndex) => {
      const effect = postingOf(appended.event);
      if (!effect) return;
      rows.push({
        eventIndex,
        entryId: effect.entryId,
        accountId: appended.accountId,
        currency: effect.currency,
        amountMinor: effect.amountMinor,
      });
      const list = byEntry.get(effect.entryId) ?? [];
      list.push(appended);
      byEntry.set(effect.entryId, list);
    });
    for (const [entryId, events] of byEntry) {
      assertEntryBalanced(entryId, events, (id) => this.get(id)?.currency);
    }
    return rows;
  }
}

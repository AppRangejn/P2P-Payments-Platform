import {
  AccountState,
  applyEvent,
  availableMinor,
  captureHold,
  credit,
  debit,
  deposit,
  DomainError,
  expireHold,
  LedgerEvent,
  openAccount,
  placeHold,
  releaseHold,
  replay,
  withdraw,
} from '../../src/ledger/domain';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const LATER = new Date('2026-12-16T12:15:00.000Z');
const MUCH_LATER = new Date('2026-12-16T13:00:00.000Z');

const opened = openAccount({
  accountId: 'acc-1',
  kind: 'user',
  currency: 'USD',
  ownerId: 'user-1',
});

function hold(id: string, amount: bigint) {
  return { holdId: id, amount, expiresAt: LATER, reference: 't1' };
}

/** Applies events one by one, as the write path does. */
function fold(state: AccountState | undefined, ...events: LedgerEvent[]) {
  return events.reduce<AccountState | undefined>(
    applyEvent,
    state,
  ) as AccountState;
}

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    return (err as DomainError).code;
  }
  return undefined;
}

describe('balance projection from the event stream', () => {
  it('rebuilds posted, held, active holds and version from a stream', () => {
    const events: LedgerEvent[] = [opened];
    let state = applyEvent(undefined, opened);
    const step = (event: LedgerEvent) => {
      events.push(event);
      state = applyEvent(state, event);
    };

    step(deposit(state, 'e1', 10000n)); //                 posted 100.00
    step(placeHold(state, hold('h1', 3000n), NOW)); //     held 30.00
    step(placeHold(state, hold('h2', 1000n), NOW)); //     held 40.00
    step(withdraw(state, 'e2', 2000n)); //                 posted 80.00
    step(captureHold(state, 'h1', 'e3')); //               posted 50.00, held 10.00
    step(credit(state, 'e4', 500n, 'transfer', 'acc-2')); // posted 55.00

    expect(state).toEqual<AccountState>({
      accountId: 'acc-1',
      kind: 'user',
      currency: 'USD',
      ownerId: 'user-1',
      status: 'active',
      postedMinor: 5500n,
      heldMinor: 1000n,
      activeHolds: new Map([
        ['h2', { amountMinor: 1000n, expiresAt: LATER, reference: 't1' }],
      ]),
      version: 7,
    });
    // Full replay gives exactly the incrementally maintained state.
    expect(replay(events)).toEqual(state);
  });

  it('a released hold makes the money available again without a posting', () => {
    let state = applyEvent(undefined, opened);
    state = applyEvent(state, deposit(state, 'e1', 1000n));
    state = applyEvent(state, placeHold(state, hold('h1', 400n), NOW));
    expect(availableMinor(state)).toBe(600n);

    state = applyEvent(state, releaseHold(state, 'h1', 'saga failed'));
    expect(state.postedMinor).toBe(1000n);
    expect(state.heldMinor).toBe(0n);
    expect(availableMinor(state)).toBe(1000n);
  });

  it('an empty stream has no state', () => {
    expect(replay([])).toBeUndefined();
  });

  describe('rejects streams that cannot exist', () => {
    const funded = fold(undefined, opened, {
      type: 'MoneyDeposited',
      payload: { entryId: 'e0', amountMinor: '20000', currency: 'USD' },
    });
    const withHold = applyEvent(
      funded,
      placeHold(funded, hold('h1', 10000n), NOW),
    );

    it.each<[string, AccountState | undefined, LedgerEvent[]]>([
      [
        'a posting before AccountOpened',
        undefined,
        [
          {
            type: 'MoneyDeposited',
            payload: { entryId: 'e', amountMinor: '1', currency: 'USD' },
          },
        ],
      ],
      ['a second AccountOpened', funded, [opened]],
      [
        'a posting in another currency',
        funded,
        [
          {
            type: 'MoneyDeposited',
            payload: { entryId: 'e', amountMinor: '1', currency: 'EUR' },
          },
        ],
      ],
      [
        'closing a hold that was never placed',
        funded,
        [
          {
            type: 'HoldReleased',
            payload: { holdId: 'nope', amountMinor: '1', reason: 'x' },
          },
        ],
      ],
      [
        'closing a hold for a different amount than reserved',
        withHold,
        [
          {
            type: 'HoldReleased',
            payload: { holdId: 'h1', amountMinor: '9999', reason: 'x' },
          },
        ],
      ],
      [
        'placing the same hold id twice',
        withHold,
        [
          {
            type: 'HoldPlaced',
            payload: {
              holdId: 'h1',
              amountMinor: '1',
              expiresAt: LATER.toISOString(),
              reference: 'r',
            },
          },
        ],
      ],
    ])('%s', (_name, start, events) => {
      expect(errorCode(() => fold(start, ...events))).toBe(
        'INVALID_EVENT_SEQUENCE',
      );
    });

    it('an unknown event type', () => {
      const bogus = {
        type: 'MoneyPrinted',
        payload: {},
      } as unknown as LedgerEvent;
      expect(errorCode(() => applyEvent(funded, bogus))).toBe(
        'UNKNOWN_EVENT_TYPE',
      );
    });
  });

  /**
   * Review finding: a hold captured twice through a stale hold read would pay
   * the receiver twice. The open holds now live in the stream state, so the
   * second capture is refused when deciding AND when applying/replaying.
   */
  it('a hold can be captured only once, even when deciding from a stale state', () => {
    let state = fold(undefined, opened);
    state = applyEvent(state, deposit(state, 'e0', 20000n));
    state = applyEvent(state, placeHold(state, hold('A', 10000n), NOW));
    state = applyEvent(state, placeHold(state, hold('B', 10000n), NOW));

    const stale = state;
    const first = captureHold(stale, 'A', 'x1');
    const second = captureHold(stale, 'A', 'x2'); // decided from stale state

    state = applyEvent(state, first);
    expect(errorCode(() => captureHold(state, 'A', 'x3'))).toBe(
      'HOLD_NOT_ACTIVE',
    );
    expect(errorCode(() => applyEvent(state, second))).toBe(
      'INVALID_EVENT_SEQUENCE',
    );
    // B is untouched and can still be closed normally.
    expect(state.activeHolds.has('B')).toBe(true);
    expect(releaseHold(state, 'B', 'x').type).toBe('HoldReleased');
  });

  /**
   * Review finding: two debits decided from the same pre-state each pass the
   * funds check. Applying them one after another must reject the second, so
   * an entry touching one account twice cannot overdraw it.
   */
  it('rejects a second debit decided from the same stale state', () => {
    let state = fold(undefined, opened);
    state = applyEvent(state, deposit(state, 'e0', 10000n));
    const d1 = debit(state, 'e1', 10000n, 'transfer');
    const d2 = debit(state, 'e1', 10000n, 'transfer');
    state = applyEvent(state, d1);
    expect(errorCode(() => applyEvent(state, d2))).toBe(
      'INVALID_EVENT_SEQUENCE',
    );

    // Same for a hold decided from a state that did not see the debit yet.
    let other = fold(undefined, opened);
    other = applyEvent(other, deposit(other, 'e0', 10000n));
    const h = placeHold(other, hold('h1', 10000n), NOW);
    other = applyEvent(other, debit(other, 'e1', 1n, 'transfer'));
    expect(errorCode(() => applyEvent(other, h))).toBe(
      'INVALID_EVENT_SEQUENCE',
    );
  });

  /**
   * Property check: whatever sequence of operations is attempted (rejected
   * ones are simply not applied, as in the real write path), a user account
   * never ends up with negative available money, `heldMinor` always equals
   * the sum of open holds, and a replay matches the incremental state.
   * Some steps decide two events for one account in a row (multi-leg entry).
   * Seeded PRNG, so a failure is reproducible.
   */
  it('random operation sequences never overdraw and always replay identically', () => {
    let seed = 42;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };

    for (let run = 0; run < 200; run++) {
      let state = applyEvent(undefined, opened);
      const events: LedgerEvent[] = [opened];
      let holdSeq = 0;

      const decide = (i: number): LedgerEvent => {
        const amount = BigInt(random(5000) + 1);
        const entry = `e-${run}-${i}`;
        const open = [...state.activeHolds.keys()];
        const someHold = open.length ? open[random(open.length)] : 'none';
        switch (random(7)) {
          case 0:
            return deposit(state, entry, amount);
          case 1:
            return withdraw(state, entry, amount);
          case 2:
            return debit(state, entry, amount, 'transfer');
          case 3:
            return placeHold(state, hold(`h-${run}-${holdSeq++}`, amount), NOW);
          case 4:
            return captureHold(state, someHold, entry);
          case 5:
            return expireHold(state, someHold, MUCH_LATER);
          default:
            return releaseHold(state, someHold, 'x');
        }
      };

      for (let i = 0; i < 40; i++) {
        // Every few steps decide two events from the same pre-state, then
        // apply both: the reducer must refuse whatever would overdraw.
        const pair = random(4) === 0;
        let decided: LedgerEvent[];
        try {
          decided = pair ? [decide(i), decide(i)] : [decide(i)];
        } catch (err) {
          if (err instanceof DomainError) continue; // rejected: nothing appended
          throw err;
        }
        try {
          const next = fold(state, ...decided);
          events.push(...decided);
          state = next;
        } catch (err) {
          // The whole entry is rolled back, exactly like the DB transaction.
          if (
            err instanceof DomainError &&
            err.code === 'INVALID_EVENT_SEQUENCE'
          )
            continue;
          throw err;
        }

        expect(availableMinor(state)).toBeGreaterThanOrEqual(0n);
        const openSum = [...state.activeHolds.values()].reduce(
          (sum, h) => sum + h.amountMinor,
          0n,
        );
        expect(state.heldMinor).toBe(openSum);
      }
      expect(replay(events)).toEqual(state);
    }
  });
});

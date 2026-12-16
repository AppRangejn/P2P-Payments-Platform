import {
  AccountState,
  applyEvent,
  availableMinor,
  blockAccount,
  captureHold,
  credit,
  debit,
  deposit,
  DomainError,
  DomainErrorCode,
  LedgerEvent,
  expireHold,
  MAX_BALANCE_MINOR,
  openAccount,
  placeHold,
  releaseHold,
  unblockAccount,
  withdraw,
} from '../../src/ledger/domain';

const NOW = new Date('2026-12-16T12:00:00.000Z');
const LATER = new Date('2026-12-16T12:15:00.000Z');

const HOLD = 'hold-1';

/** A user account; when `held` > 0 it has one active hold `hold-1` of that amount. */
function userAccount(posted = 0n, held = 0n): AccountState {
  return {
    accountId: 'acc-user',
    kind: 'user',
    currency: 'USD',
    ownerId: 'user-1',
    status: 'active',
    postedMinor: posted,
    heldMinor: held,
    activeHolds: new Map(
      held > 0n
        ? [[HOLD, { amountMinor: held, expiresAt: LATER, reference: 't-1' }]]
        : [],
    ),
    version: 3,
  };
}

function codeOf(fn: () => unknown): DomainErrorCode | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof DomainError) return err.code;
    throw err;
  }
  return undefined;
}

describe('account decisions', () => {
  describe('spending is limited to available = posted - held', () => {
    it('withdraws when enough is available', () => {
      const event = withdraw(userAccount(10000n), 'e1', 10000n);
      expect(event).toEqual({
        type: 'MoneyWithdrawn',
        payload: { entryId: 'e1', amountMinor: '10000', currency: 'USD' },
      });
    });

    it('refuses to spend money reserved by a hold', () => {
      // posted 100.00, held 30.00 -> only 70.00 available
      const state = userAccount(10000n, 3000n);
      expect(availableMinor(state)).toBe(7000n);
      expect(codeOf(() => withdraw(state, 'e1', 7001n))).toBe(
        'INSUFFICIENT_FUNDS',
      );
      expect(codeOf(() => debit(state, 'e1', 7001n, 'transfer'))).toBe(
        'INSUFFICIENT_FUNDS',
      );
      expect(
        codeOf(() =>
          placeHold(
            state,
            { holdId: 'h2', amount: 7001n, expiresAt: LATER, reference: 'r' },
            NOW,
          ),
        ),
      ).toBe('INSUFFICIENT_FUNDS');
      expect(() => withdraw(state, 'e1', 7000n)).not.toThrow();
    });

    it('lets system accounts go negative (they mirror money outside the system)', () => {
      const external: AccountState = {
        ...userAccount(0n),
        accountId: 'external:USD',
        kind: 'external',
        ownerId: null,
      };
      expect(() => debit(external, 'e1', 50000n, 'deposit')).not.toThrow();
    });

    it.each([0n, -1n])('rejects a non-positive amount %s', (amount) => {
      expect(codeOf(() => deposit(userAccount(), 'e1', amount))).toBe(
        'INVALID_AMOUNT',
      );
      expect(
        codeOf(() => credit(userAccount(), 'e1', amount, 'transfer')),
      ).toBe('INVALID_AMOUNT');
    });

    it('refuses a credit that would push a user balance over the limit', () => {
      const state = userAccount(MAX_BALANCE_MINOR - 1n);
      expect(codeOf(() => deposit(state, 'e1', 2n))).toBe(
        'BALANCE_LIMIT_EXCEEDED',
      );
      expect(() => deposit(state, 'e1', 1n)).not.toThrow();
    });
  });

  describe('blocked accounts', () => {
    const blocked: AccountState = {
      ...userAccount(10000n, 3000n),
      status: 'blocked',
    };

    it('neither send nor receive money', () => {
      expect(codeOf(() => withdraw(blocked, 'e1', 1n))).toBe('ACCOUNT_BLOCKED');
      expect(codeOf(() => credit(blocked, 'e1', 1n, 'transfer'))).toBe(
        'ACCOUNT_BLOCKED',
      );
      expect(codeOf(() => captureHold(blocked, HOLD, 'e1'))).toBe(
        'ACCOUNT_BLOCKED',
      );
    });

    it('can still get reserved money back (compensation must always work)', () => {
      expect(releaseHold(blocked, HOLD, 'receiver blocked').type).toBe(
        'HoldReleased',
      );
    });

    it('cannot be blocked twice, and unblock requires a blocked account', () => {
      expect(codeOf(() => blockAccount(blocked, 'x'))).toBe('ACCOUNT_BLOCKED');
      expect(codeOf(() => unblockAccount(userAccount(), 'x'))).toBe(
        'ACCOUNT_NOT_BLOCKED',
      );
      expect(unblockAccount(blocked, 'review done').type).toBe(
        'AccountUnblocked',
      );
    });
  });

  describe('holds', () => {
    it('places a hold with an expiry in the future only', () => {
      const input = {
        holdId: 'h1',
        amount: 100n,
        expiresAt: NOW,
        reference: 'r',
      };
      expect(codeOf(() => placeHold(userAccount(1000n), input, NOW))).toBe(
        'INVALID_HOLD_EXPIRY',
      );
      expect(
        placeHold(userAccount(1000n), { ...input, expiresAt: LATER }, NOW)
          .payload,
      ).toEqual({
        holdId: 'h1',
        amountMinor: '100',
        expiresAt: LATER.toISOString(),
        reference: 'r',
      });
    });

    it.each<[string, (s: AccountState) => LedgerEvent]>([
      ['released', (s) => releaseHold(s, HOLD, 'saga failed')],
      ['expired', (s) => expireHold(s, HOLD, LATER)],
      ['captured', (s) => captureHold(s, HOLD, 'e1')],
    ])(
      'cannot release, expire or capture a hold that is already %s',
      (_status, close) => {
        const open = userAccount(10000n, 3000n);
        const closed = applyEvent(open, close(open));
        expect(closed.activeHolds.has(HOLD)).toBe(false);
        expect(codeOf(() => releaseHold(closed, HOLD, 'x'))).toBe(
          'HOLD_NOT_ACTIVE',
        );
        expect(codeOf(() => expireHold(closed, HOLD, LATER))).toBe(
          'HOLD_NOT_ACTIVE',
        );
        expect(codeOf(() => captureHold(closed, HOLD, 'e2'))).toBe(
          'HOLD_NOT_ACTIVE',
        );
      },
    );

    it('cannot touch a hold that is not on this account', () => {
      expect(
        codeOf(() =>
          captureHold(userAccount(10000n, 3000n), 'hold-of-someone-else', 'e1'),
        ),
      ).toBe('HOLD_NOT_ACTIVE');
    });

    it('refuses to reuse the id of an open hold', () => {
      expect(
        codeOf(() =>
          placeHold(
            userAccount(10000n, 3000n),
            { holdId: HOLD, amount: 1n, expiresAt: LATER, reference: 'r' },
            NOW,
          ),
        ),
      ).toBe('HOLD_NOT_ACTIVE');
    });

    it('expires a hold only once its deadline has passed', () => {
      const state = userAccount(10000n, 3000n);
      expect(codeOf(() => expireHold(state, HOLD, NOW))).toBe(
        'HOLD_NOT_EXPIRED',
      );
      expect(expireHold(state, HOLD, LATER).type).toBe('HoldExpired');
    });

    it('captures the reserved amount without re-checking available funds', () => {
      // Everything available is already reserved: capture must still succeed.
      const state = userAccount(3000n, 3000n);
      expect(captureHold(state, HOLD, 'e1').payload).toEqual({
        holdId: 'hold-1',
        entryId: 'e1',
        amountMinor: '3000',
        currency: 'USD',
      });
    });
  });

  describe('opening and kind rules', () => {
    it('requires an owner for user accounts and none for system accounts', () => {
      expect(
        codeOf(() =>
          openAccount({
            accountId: 'a',
            kind: 'user',
            currency: 'USD',
            ownerId: null,
          }),
        ),
      ).toBe('INVALID_ACCOUNT_KIND');
      expect(
        codeOf(() =>
          openAccount({
            accountId: 'a',
            kind: 'fx',
            currency: 'USD',
            ownerId: 'u',
          }),
        ),
      ).toBe('INVALID_ACCOUNT_KIND');
    });

    it('allows mock rails and holds only on user accounts', () => {
      const fx: AccountState = { ...userAccount(), kind: 'fx', ownerId: null };
      expect(codeOf(() => deposit(fx, 'e1', 1n))).toBe('INVALID_ACCOUNT_KIND');
      expect(
        codeOf(() =>
          placeHold(
            fx,
            { holdId: 'h', amount: 1n, expiresAt: LATER, reference: 'r' },
            NOW,
          ),
        ),
      ).toBe('INVALID_ACCOUNT_KIND');
    });
  });

  it('decisions never mutate the state they are given', () => {
    const state = userAccount(10000n, 3000n);
    const snapshot = { ...state };
    const event = withdraw(state, 'e1', 100n);
    applyEvent(state, event);
    expect(state).toEqual(snapshot);
  });
});

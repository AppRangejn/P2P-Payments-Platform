import {
  assertEntryBalanced,
  Currency,
  DomainError,
  LedgerEvent,
  PendingEvent,
} from '../../src/ledger/domain';

const E = 'entry-1';

// Currency of each account as the write path would know it from the locked
// account rows. Unlisted accounts are USD.
const ACCOUNT_CURRENCY: Record<string, Currency> = {
  'fx:EUR': 'EUR',
  'bob-eur': 'EUR',
};
const currencyOf = (accountId: string): Currency =>
  ACCOUNT_CURRENCY[accountId] ?? 'USD';

function credited(
  accountId: string,
  amount: bigint,
  currency: Currency = 'USD',
  entryId = E,
): PendingEvent {
  return {
    accountId,
    event: {
      type: 'AccountCredited',
      payload: {
        entryId,
        amountMinor: amount.toString(),
        currency,
        reason: 'transfer',
      },
    },
  };
}

function debited(
  accountId: string,
  amount: bigint,
  currency: Currency = 'USD',
): PendingEvent {
  return {
    accountId,
    event: {
      type: 'AccountDebited',
      payload: {
        entryId: E,
        amountMinor: amount.toString(),
        currency,
        reason: 'transfer',
      },
    },
  };
}

function errorCodeOf(events: PendingEvent[]): string | undefined {
  try {
    assertEntryBalanced(E, events, currencyOf);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    return (err as DomainError).code;
  }
  return undefined;
}

describe('journal entry: double-entry gate before commit', () => {
  it('accepts a two-leg entry whose postings sum to zero and returns them signed', () => {
    const postings = assertEntryBalanced(
      E,
      [debited('alice', 2500n), credited('bob', 2500n)],
      currencyOf,
    );
    expect(postings).toEqual([
      { accountId: 'alice', currency: 'USD', amountMinor: -2500n },
      { accountId: 'bob', currency: 'USD', amountMinor: 2500n },
    ]);
    expect(postings.reduce((s, p) => s + p.amountMinor, 0n)).toBe(0n);
  });

  it('accepts a cross-currency entry balanced per currency through fx accounts', () => {
    const postings = assertEntryBalanced(
      E,
      [
        debited('alice', 10000n, 'USD'),
        credited('fx:USD', 10000n, 'USD'),
        debited('fx:EUR', 9200n, 'EUR'),
        credited('bob-eur', 9200n, 'EUR'),
      ],
      currencyOf,
    );
    expect(postings).toHaveLength(4);
  });

  it('treats a hold capture as the debit leg of its entry', () => {
    const capture: PendingEvent = {
      accountId: 'alice',
      event: {
        type: 'HoldCaptured',
        payload: {
          holdId: 'h1',
          entryId: E,
          amountMinor: '700',
          currency: 'USD',
        },
      },
    };
    expect(errorCodeOf([capture, credited('bob', 700n)])).toBeUndefined();
    expect(errorCodeOf([capture, credited('bob', 701n)])).toBe(
      'UNBALANCED_ENTRY',
    );
  });

  it('ignores non-posting events (holds, opens) when summing', () => {
    const hold: PendingEvent = {
      accountId: 'alice',
      event: {
        type: 'HoldPlaced',
        payload: {
          holdId: 'h1',
          amountMinor: '999',
          expiresAt: '2030-01-01T00:00:00.000Z',
          reference: 't1',
        },
      },
    };
    expect(
      errorCodeOf([hold, debited('alice', 5n), credited('bob', 5n)]),
    ).toBeUndefined();
  });

  it.each<[string, PendingEvent[]]>([
    [
      'postings that do not sum to zero',
      [debited('alice', 100n), credited('bob', 99n)],
    ],
    [
      'an entry that nets to zero only across different currencies',
      [debited('alice', 100n, 'USD'), credited('bob-eur', 100n, 'EUR')],
    ],
    [
      // Balanced by payload, but EUR money cannot land on USD accounts.
      'postings in a currency other than the account currency',
      [debited('alice', 100n, 'EUR'), credited('bob', 100n, 'EUR')],
    ],
    ['a single posting (money created from nothing)', [credited('bob', 100n)]],
    ['an entry with no postings at all', []],
    [
      'postings that all hit the same account',
      [debited('alice', 100n), credited('alice', 100n)],
    ],
    [
      'a zero-amount posting',
      [debited('alice', 100n), credited('bob', 100n), credited('carol', 0n)],
    ],
    [
      'a posting that belongs to another entry',
      [debited('alice', 100n), credited('bob', 100n, 'USD', 'other')],
    ],
  ])('rejects %s', (_name, events) => {
    expect(errorCodeOf(events)).toBe('UNBALANCED_ENTRY');
  });

  it.each(['100.0000001', '1e2', '-100', '', '007', '9223372036854775808'])(
    'treats a malformed payload amount %j as an invariant violation',
    (amountMinor) => {
      const tampered = credited('bob', 100n);
      (
        tampered.event as LedgerEvent & { payload: { amountMinor: string } }
      ).payload.amountMinor = amountMinor;
      expect(errorCodeOf([debited('alice', 100n), tampered])).toBe(
        'INVALID_EVENT_SEQUENCE',
      );
    },
  );
});

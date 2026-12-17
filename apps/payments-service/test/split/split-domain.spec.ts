import {
  SplitRuleError,
  billStatus,
  assertDueInFuture,
  canonicalizeBill,
  equalShares,
  hashBill,
} from '../../src/split/split-domain';

const NOW = new Date('2026-01-01T00:00:00Z');
const people = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ email: `p${i}@x.io` }));

describe('equalShares', () => {
  it('gives the remainder to the first participants and sums exactly', () => {
    expect(equalShares(10000n, 3)).toEqual([3334n, 3333n, 3333n]);
  });

  it('always sums to the total (property)', () => {
    for (let total = 1n; total < 400n; total++) {
      for (let n = 1; n <= 20; n++) {
        if (total < BigInt(n)) continue;
        const shares = equalShares(total, n);
        expect(shares.reduce((a, b) => a + b, 0n)).toBe(total);
        expect(shares.every((s) => s > 0n)).toBe(true);
      }
    }
  });

  it('refuses a total that cannot give everyone a minor unit', () => {
    expect(() => equalShares(2n, 3)).toThrow(SplitRuleError);
  });
});

describe('billStatus', () => {
  it('aggregates shares', () => {
    expect(billStatus(0, 3)).toBe('PENDING');
    expect(billStatus(2, 3)).toBe('PARTIALLY_PAID');
    expect(billStatus(3, 3)).toBe('SETTLED');
  });
  it('rejects impossible counts', () => {
    expect(() => billStatus(4, 3)).toThrow(SplitRuleError);
  });
});

describe('canonicalizeBill', () => {
  const base = { currency: 'USD' as const };

  it('splits equally', () => {
    const b = canonicalizeBill(
      { ...base, total: '100.00', participants: people(3) },
      'me@x.io',
    );
    expect(b.totalMinor).toBe(10000n);
    expect(b.shares.map((s) => s.amountMinor)).toEqual([3334n, 3333n, 3333n]);
  });

  it('takes custom shares and derives the total', () => {
    const b = canonicalizeBill(
      {
        ...base,
        participants: [
          { email: 'a@x.io', amount: '10.50' },
          { email: 'b@x.io', amount: '4.50' },
        ],
      },
      'me@x.io',
    );
    expect(b.totalMinor).toBe(1500n);
  });

  it.each([
    [
      'mixed modes',
      {
        total: '10',
        participants: [{ email: 'a@x.io', amount: '5' }, { email: 'b@x.io' }],
      },
    ],
    [
      'total mismatch',
      { total: '10', participants: [{ email: 'a@x.io', amount: '5' }] },
    ],
    ['no total for equal', { participants: people(2) }],
    [
      'duplicate (case-insensitive)',
      { total: '10', participants: [{ email: 'A@x.io' }, { email: 'a@X.io' }] },
    ],
    [
      'initiator included',
      { total: '10', participants: [{ email: 'ME@x.io' }] },
    ],
    ['too many', { total: '100', participants: people(21) }],
  ])('refuses %s', (_name, input) => {
    expect(() =>
      canonicalizeBill({ ...base, ...input } as never, 'me@x.io'),
    ).toThrow(SplitRuleError);
  });

  it('hashes "10" and "10.00" alike but not different totals', () => {
    const h = (total: string) =>
      hashBill(
        canonicalizeBill(
          { ...base, total, participants: people(2) },
          'me@x.io',
        ),
      );
    expect(h('10')).toBe(h('10.00'));
    expect(h('10')).not.toBe(h('11'));
  });

  it('accepts a past dueAt as a shape (replays must work) but refuses it for a new bill', () => {
    const b = canonicalizeBill(
      {
        ...base,
        total: '10',
        dueAt: '2025-01-01T00:00:00Z',
        participants: people(1),
      },
      'me@x.io',
    );
    expect(() => assertDueInFuture(b, NOW)).toThrow(SplitRuleError);
    const future = canonicalizeBill(
      {
        ...base,
        total: '10',
        dueAt: '2027-01-01T00:00:00Z',
        participants: people(1),
      },
      'me@x.io',
    );
    expect(() => assertDueInFuture(future, NOW)).not.toThrow();
  });
});

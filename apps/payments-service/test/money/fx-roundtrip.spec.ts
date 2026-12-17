import { convertMinor } from '../../src/money/money';
import type { Currency } from '../../src/money/currencies';

// Default table of the service (env.validation FX_RATES). Kept literal so a
// change of the default is a conscious edit of this test as well.
const RATES = {
  'USD/UAH': '41.25',
  'UAH/USD': '0.0242',
  'USD/EUR': '0.92',
  'EUR/USD': '1.086',
  'EUR/UAH': '44.8',
  'UAH/EUR': '0.0223',
} as const;

const pair = (p: string) => p.split('/') as [Currency, Currency];

describe('FX rounding never creates money on a round trip', () => {
  // Half-up rounding turned 0.21 UAH into 1 US cent and 1 US cent into 41
  // kopecks: +20 kopecks per round trip, invisible to the zero-sum check
  // because both legs balance. Credits are rounded DOWN (in the system's favour)
  // so a round trip with rate product <= 1 can never profit.
  it('A -> B -> A returns at most the input for every pair and amount 1..3000', () => {
    const failures: string[] = [];
    for (const forward of Object.keys(RATES) as (keyof typeof RATES)[]) {
      const [a, b] = pair(forward);
      const back = `${b}/${a}` as keyof typeof RATES;
      for (let amount = 1n; amount <= 3000n; amount++) {
        const mid = convertMinor(amount, a, b, RATES[forward]);
        if (mid <= 0n) continue; // a zero credit is rejected before any money moves
        const returned = convertMinor(mid, b, a, RATES[back]);
        if (returned > amount)
          failures.push(`${amount} ${a} -> ${mid} ${b} -> ${returned} ${a}`);
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
  });

  it('the reported UAH/USD case: 0.21 UAH no longer buys a cent that sells back for 0.41 UAH', () => {
    // 21 kopecks * 0.0242 = 0.508 cents: floored to 0, which the saga rejects
    // as a zero credit instead of minting a cent.
    expect(convertMinor(21n, 'UAH', 'USD', RATES['UAH/USD'])).toBe(0n);
    // The smallest amount that buys a cent (42 kopecks) sells back for less.
    const mid = convertMinor(42n, 'UAH', 'USD', RATES['UAH/USD']);
    expect(mid).toBe(1n);
    expect(
      convertMinor(mid, 'USD', 'UAH', RATES['USD/UAH']),
    ).toBeLessThanOrEqual(42n);
  });
});

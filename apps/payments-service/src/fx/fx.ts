import { Currency } from '../money/currencies';
import { convertMinor, isValidRate } from '../money/money';

const MAX_BIGINT = 2n ** 63n - 1n;

/** A priced conversion: what the recipient gets at which rate, and until when. */
export interface FxQuote {
  quoteId: string;
  rate: string;
  creditMinor: bigint;
  expiresAt: Date;
}

/** Seam for a real fx-service (optional bonus of the spec); static table today. */
export interface FxQuoteProvider {
  /** Returns undefined when the pair is not supported. */
  quote(
    from: Currency,
    to: Currency,
    amountMinor: bigint,
    now: Date,
    quoteId: string,
  ): FxQuote | undefined;
}

/**
 * Static rate table: `{ "USD/UAH": "41.25", ... }`. Rates are decimal strings
 * (never floats). The credit is computed with the same rounding rule ledger
 * verifies, so a correctly priced capture can never be FX_AMOUNT_MISMATCH.
 */
export class StaticRateProvider implements FxQuoteProvider {
  constructor(
    private readonly rates: Readonly<Record<string, string>>,
    private readonly ttlSeconds: number,
  ) {
    for (const [pair, rate] of Object.entries(rates)) {
      if (!/^[A-Z]{3}\/[A-Z]{3}$/.test(pair) || !isValidRate(rate)) {
        throw new Error(`Invalid FX rate entry: ${pair}`);
      }
    }
    assertNoArbitrage(rates);
  }

  quote(
    from: Currency,
    to: Currency,
    amountMinor: bigint,
    now: Date,
    quoteId: string,
  ): FxQuote | undefined {
    const rate = this.rates[`${from}/${to}`];
    if (rate === undefined) return undefined;
    const creditMinor = convertMinor(amountMinor, from, to, rate);
    // A transfer that rounds to nothing would be a free debit: refuse it.
    if (creditMinor <= 0n) return undefined;
    // Must fit the bigint column; a huge amount x rate would otherwise make
    // the saga write fail forever instead of failing cleanly.
    if (creditMinor > MAX_BIGINT) return undefined;
    return {
      quoteId,
      rate,
      creditMinor,
      expiresAt: new Date(now.getTime() + this.ttlSeconds * 1000),
    };
  }
}

/** Decimal rate string -> exact [numerator, denominator] pair. */
function toFraction(rate: string): [bigint, bigint] {
  const [whole, frac = ''] = rate.split('.');
  return [BigInt(whole + frac), 10n ** BigInt(frac.length)];
}

/**
 * Refuses a rate table that contains ANY cycle (A->B->A, A->B->C->A, ... of
 * any length) whose rate product exceeds 1: such a cycle lets a user loop
 * their own wallets and drain the system FX accounts, and floor rounding does
 * not stop it. Exact rational arithmetic (bigint), no floats. Every
 * profitable closed walk contains a profitable simple cycle, so a DFS over
 * simple cycles is complete; the currency set is tiny, so it is cheap.
 */
export function assertNoArbitrage(
  rates: Readonly<Record<string, string>>,
): void {
  const out = new Map<string, Array<[string, bigint, bigint]>>();
  for (const [pair, rate] of Object.entries(rates)) {
    const [a, b] = pair.split('/');
    const [num, den] = toFraction(rate);
    const list = out.get(a) ?? [];
    list.push([b, num, den]);
    out.set(a, list);
  }
  const order = [...out.keys()].sort();
  const rank = new Map(order.map((n, i) => [n, i]));

  // Cycles are enumerated from their lowest-ranked node only (each once).
  for (const start of order) {
    const startRank = rank.get(start) as number;
    const walk = (
      node: string,
      num: bigint,
      den: bigint,
      path: string[],
    ): void => {
      for (const [next, n, d] of out.get(node) ?? []) {
        const nextRank = rank.get(next);
        if (next === start) {
          if (num * n > den * d) {
            throw new Error(
              `FX arbitrage cycle ${[...path, start].join('->')}`,
            );
          }
        } else if (
          nextRank !== undefined &&
          nextRank > startRank &&
          !path.includes(next)
        ) {
          walk(next, num * n, den * d, [...path, next]);
        }
      }
    };
    walk(start, 1n, 1n, [start]);
  }
}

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
 * Refuses a rate table where converting through a cycle (A->B->A or
 * A->B->C->A) returns more than it started with. Without a spread such a cycle
 * lets a user loop their own wallets and drain the system FX accounts.
 * Exact rational arithmetic; product of rates must be <= 1.
 */
export function assertNoArbitrage(
  rates: Readonly<Record<string, string>>,
): void {
  const edges = new Map<string, [bigint, bigint]>();
  const nodes = new Set<string>();
  for (const [pair, rate] of Object.entries(rates)) {
    edges.set(pair, toFraction(rate));
    const [a, b] = pair.split('/');
    nodes.add(a);
    nodes.add(b);
  }
  const rate = (a: string, b: string) => edges.get(`${a}/${b}`);
  for (const a of nodes) {
    for (const b of nodes) {
      if (a === b) continue;
      const ab = rate(a, b);
      if (!ab) continue;
      const ba = rate(b, a);
      if (ba && ab[0] * ba[0] > ab[1] * ba[1]) {
        throw new Error(`FX arbitrage cycle ${a}->${b}->${a}`);
      }
      for (const c of nodes) {
        if (c === a || c === b) continue;
        const bc = rate(b, c);
        const ca = rate(c, a);
        if (bc && ca && ab[0] * bc[0] * ca[0] > ab[1] * bc[1] * ca[1]) {
          throw new Error(`FX arbitrage cycle ${a}->${b}->${c}->${a}`);
        }
      }
    }
  }
}

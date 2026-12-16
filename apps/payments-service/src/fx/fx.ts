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

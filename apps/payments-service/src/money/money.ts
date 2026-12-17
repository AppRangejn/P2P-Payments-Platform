import { Currency, currencyExponent } from './currencies';

/**
 * Money is an integer number of minor units (`bigint`) everywhere inside the
 * service; JS `number` is never used for amounts. On the API amounts are
 * decimal strings in major units ("20.00"). Parsing is strict and never
 * rounds: "1.001" USD is rejected, not rounded.
 *
 * Mirrors ledger-service/src/ledger/domain/money.ts (parseAmount, formatMinor);
 * FX conversion arrives with the saga executor.
 */

/** Upper bound of a single operation (1e9 major units at exponent 2). */
export const MAX_OPERATION_MINOR = 10n ** 11n;

export class InvalidAmountError extends Error {}

// No sign, no exponent, no leading zeros, no spaces; fraction optional.
const DECIMAL = /^(0|[1-9]\d*)(?:\.(\d+))?$/;
const MAX_INPUT_LENGTH = 32;

/** Parses a positive amount like "20.00" into minor units of `currency`. */
export function parseAmount(input: unknown, currency: Currency): bigint {
  if (typeof input !== 'string') {
    throw new InvalidAmountError(
      'Amount must be a decimal string, e.g. "20.00"',
    );
  }
  if (input.length > MAX_INPUT_LENGTH) {
    throw new InvalidAmountError('Amount is too long');
  }
  const match = DECIMAL.exec(input);
  if (!match) {
    throw new InvalidAmountError(
      'Amount must be a decimal string, e.g. "20.00"',
    );
  }
  const exponent = currencyExponent(currency);
  const fraction = match[2] ?? '';
  if (fraction.length > exponent) {
    throw new InvalidAmountError(
      `${currency} allows at most ${exponent} decimal places`,
    );
  }
  const minor =
    BigInt(match[1]) * 10n ** BigInt(exponent) +
    BigInt(fraction.padEnd(exponent, '0') || '0');
  if (minor <= 0n) throw new InvalidAmountError('Amount must be positive');
  if (minor > MAX_OPERATION_MINOR) {
    throw new InvalidAmountError('Amount exceeds the per-operation limit');
  }
  return minor;
}

/** Formats minor units as a decimal string in major units: 2000n → "20.00". */
export function formatMinor(minor: bigint, currency: Currency): string {
  const exponent = currencyExponent(currency);
  const negative = minor < 0n;
  const digits = (negative ? -minor : minor)
    .toString()
    .padStart(exponent + 1, '0');
  const integer = digits.slice(0, digits.length - exponent);
  const fraction = digits.slice(digits.length - exponent);
  return `${negative ? '-' : ''}${integer}${exponent > 0 ? `.${fraction}` : ''}`;
}

// FX rate: positive decimal, "units of the target currency per one unit of
// the source currency", at most 12 fraction digits (same grammar as ledger).
const RATE = /^(0|[1-9]\d{0,11})(?:\.(\d{1,12}))?$/;

export function isValidRate(rate: string): boolean {
  const m = RATE.exec(rate);
  return m !== null && BigInt(m[1] + (m[2] ?? '')) > 0n;
}

/**
 * Converts minor units of `from` into minor units of `to` at `rate`.
 * Exact rational arithmetic in bigint, then ONE rounding step: DOWN (floor) to
 * the target minor unit, i.e. in the system's favour. Half-up let a round trip
 * profit on tiny amounts (0.21 UAH -> 1 cent -> 0.41 UAH); with a rate product
 * <= 1 (enforced by assertNoArbitrage) floor makes any round trip a loss or a tie. This MUST stay identical to ledger's `convertMinor`:
 * ledger recomputes the credit and answers FX_AMOUNT_MISMATCH on any drift
 * (shared vectors in test/money guard it).
 */
export function convertMinor(
  amountMinor: bigint,
  from: Currency,
  to: Currency,
  rate: string,
): bigint {
  const match = RATE.exec(rate);
  if (!match || !isValidRate(rate)) {
    throw new InvalidAmountError('FX rate must be a positive decimal string');
  }
  if (amountMinor <= 0n)
    throw new InvalidAmountError('Amount must be positive');
  const fraction = match[2] ?? '';
  const rateUnits = BigInt(match[1] + fraction);
  const numerator =
    amountMinor * rateUnits * 10n ** BigInt(currencyExponent(to));
  const denominator = 10n ** BigInt(fraction.length + currencyExponent(from));
  return numerator / denominator; // floor: both operands are positive
}

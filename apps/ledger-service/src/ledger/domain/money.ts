import { Currency, currencyExponent } from './currencies';
import { DomainError } from './errors';

/**
 * Money is an integer number of minor units (`bigint`) everywhere inside the
 * service. JS `number` is never used for amounts: it silently loses precision
 * above 2^53 and cannot represent most decimal fractions exactly.
 *
 * On the public API amounts are decimal strings in major units ("20.00").
 * Parsing is strict and never rounds: "1.001" USD is rejected, not rounded,
 * because a silent rounding rule at the edge would create or destroy money.
 */

/** Upper bound of a single operation (1e9 major units at exponent 2). */
export const MAX_OPERATION_MINOR = 10n ** 11n;

/**
 * Upper bound of a user account balance. Far below the Postgres `bigint`
 * limit (~9.2e18), so sums over many accounts and entries cannot overflow.
 */
export const MAX_BALANCE_MINOR = 10n ** 15n;

// No sign, no exponent, no leading zeros, no spaces; fraction optional.
const DECIMAL = /^(0|[1-9]\d*)(?:\.(\d+))?$/;
// Generous cap that rejects absurd input before any BigInt work.
const MAX_INPUT_LENGTH = 32;

function invalid(message: string): DomainError {
  return new DomainError('INVALID_AMOUNT', message);
}

/** Parses a positive amount like "20.00" into minor units of `currency`. */
export function parseAmount(input: unknown, currency: Currency): bigint {
  if (typeof input !== 'string') {
    throw invalid('Amount must be a decimal string, e.g. "20.00"');
  }
  if (input.length > MAX_INPUT_LENGTH) {
    throw invalid('Amount is too long');
  }
  const match = DECIMAL.exec(input);
  if (!match) {
    throw invalid('Amount must be a decimal string, e.g. "20.00"');
  }
  const exponent = currencyExponent(currency);
  const fraction = match[2] ?? '';
  if (fraction.length > exponent) {
    throw invalid(`${currency} allows at most ${exponent} decimal places`);
  }
  const minor =
    BigInt(match[1]) * 10n ** BigInt(exponent) +
    BigInt(fraction.padEnd(exponent, '0') || '0');
  if (minor <= 0n) {
    throw invalid('Amount must be positive');
  }
  if (minor > MAX_OPERATION_MINOR) {
    throw invalid('Amount exceeds the per-operation limit');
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

/** Largest value of a Postgres `bigint` column (int64). */
export const PG_BIGINT_MAX = 2n ** 63n - 1n;

// Canonical integer: no leading zeros, no "-0", so one value has one spelling
// (matters when payloads are hashed or compared as strings).
const CANONICAL_INTEGER = /^(0|-?[1-9]\d{0,18})$/;

/** True if `value` is a canonical integer string that fits a Postgres bigint. */
export function isCanonicalMinor(value: unknown): value is string {
  if (typeof value !== 'string' || !CANONICAL_INTEGER.test(value)) {
    return false;
  }
  const n = BigInt(value);
  return n <= PG_BIGINT_MAX && n >= -PG_BIGINT_MAX - 1n;
}

/**
 * Parses a minor-units integer string as stored in Postgres `bigint`
 * columns (the `pg` driver returns bigint as a string).
 */
export function parseMinor(value: string): bigint {
  if (!isCanonicalMinor(value)) {
    throw invalid(`Not a minor-units integer: ${JSON.stringify(value)}`);
  }
  return BigInt(value);
}

// FX rate: positive decimal, "how many units of the target currency per one
// unit of the source currency", at most 12 fraction digits.
const RATE = /^(0|[1-9]\d{0,11})(?:\.(\d{1,12}))?$/;

/**
 * Converts minor units of `from` into minor units of `to` at `rate`.
 *
 * Exact rational arithmetic in bigint, then ONE rounding step: DOWN (floor)
 * to the target's minor unit, in the system's favour. Half-up let a round
 * trip profit on tiny amounts (0.21 UAH -> 1 cent -> 0.41 UAH) while every
 * entry still summed to zero; with a rate product <= 1 floor never does. This is the single documented FX rounding rule;
 * the payments side must price with the same rule, and the ledger rejects a
 * credit that does not match it.
 */
export function convertMinor(
  amountMinor: bigint,
  from: Currency,
  to: Currency,
  rate: string,
): bigint {
  const match = RATE.exec(rate);
  if (!match) throw invalid('FX rate must be a positive decimal string');
  const fraction = match[2] ?? '';
  const rateUnits = BigInt(match[1] + fraction);
  if (rateUnits === 0n) throw invalid('FX rate must be positive');
  if (amountMinor <= 0n) throw invalid('Amount must be positive');
  // target_minor = amount_minor / 10^e_from * rate * 10^e_to
  const numerator =
    amountMinor * rateUnits * 10n ** BigInt(currencyExponent(to));
  const denominator =
    10n ** BigInt(fraction.length + currencyExponent(from));
  return numerator / denominator; // floor: both operands are positive
}

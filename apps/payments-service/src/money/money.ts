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

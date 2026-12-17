/**
 * Money helpers. Amounts travel as decimal STRINGS (major units) or integer
 * minor-unit strings; they are never parsed into JS numbers (no float math).
 */

/** Minor-unit exponent per currency. Keep equal to ledger's currency table. */
const EXPONENT: Record<string, number> = { USD: 2, EUR: 2, UAH: 2 };

export const CURRENCIES = ['USD', 'EUR', 'UAH'] as const;
export type Currency = (typeof CURRENCIES)[number];

/** Same shape the BFF accepts for `amount` (decimal string, major units). */
export const AMOUNT_RE = /^(0|[1-9]\d*)(\.\d+)?$/;

export function exponentOf(currency: string): number {
  const e = EXPONENT[currency];
  if (e === undefined) throw new Error(`unsupported currency: ${currency}`);
  return e;
}

/** "12345" + USD -> "123.45"; "-5" -> "-0.05". Throws on non-integer input. */
export function minorToMajor(minor: string, currency: string): string {
  if (!/^-?\d+$/.test(minor)) throw new Error('minor amount must be an integer string');
  const exp = exponentOf(currency);
  const negative = minor.startsWith('-');
  const digits = (negative ? minor.slice(1) : minor).padStart(exp + 1, '0');
  const whole = digits.slice(0, digits.length - exp).replace(/^0+(?=\d)/, '');
  const frac = digits.slice(digits.length - exp);
  const out = exp === 0 ? whole : `${whole}.${frac}`;
  return negative && /[1-9]/.test(out) ? `-${out}` : out;
}

/**
 * Client-side form validation only (payments re-validates): positive amount
 * with at most the currency's decimal places.
 */
export function validateAmount(input: string, currency: string): string | null {
  const v = input.trim();
  if (!AMOUNT_RE.test(v)) return 'Введіть суму цифрами, наприклад 20.00';
  const frac = v.split('.')[1] ?? '';
  if (frac.length > exponentOf(currency)) {
    return `Не більше ${exponentOf(currency)} знаків після крапки`;
  }
  if (!/[1-9]/.test(v)) return 'Сума має бути більшою за нуль';
  if (v.length > 32) return 'Занадто велика сума';
  return null;
}

/** "12.5" + USD -> 1250n. Input must already pass `validateAmount`. */
export function majorToMinor(major: string, currency: string): bigint {
  const exp = exponentOf(currency);
  const [whole, frac = ''] = major.trim().split('.');
  return BigInt(whole + frac.padEnd(exp, '0'));
}

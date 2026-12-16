/**
 * Single list of supported currencies (validation, DTOs, system accounts).
 * The exponent is the number of minor units digits: 2 → 1.00 = 100 minor.
 */
export const SUPPORTED_CURRENCIES = ['USD', 'EUR', 'UAH'] as const;

export type Currency = (typeof SUPPORTED_CURRENCIES)[number];

const EXPONENT: Record<Currency, number> = { USD: 2, EUR: 2, UAH: 2 };

export function isCurrency(value: unknown): value is Currency {
  return (
    typeof value === 'string' &&
    (SUPPORTED_CURRENCIES as readonly string[]).includes(value)
  );
}

export function currencyExponent(currency: Currency): number {
  return EXPONENT[currency];
}

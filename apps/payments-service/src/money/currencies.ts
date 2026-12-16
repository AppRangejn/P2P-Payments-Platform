/**
 * Single list of supported currencies (validation, DTOs).
 * Mirrors ledger-service/src/ledger/domain/currencies.ts: each service is an
 * independent package, so the list is duplicated and kept equal by review and
 * by the shared vectors in test/money.
 * The exponent is the number of minor-unit digits: 2 → 1.00 = 100 minor.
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

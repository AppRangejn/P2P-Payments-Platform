/** Keep equal to ledger-service/src/ledger/domain/currencies.ts. */
export const SUPPORTED_CURRENCIES = ['USD', 'EUR', 'UAH'] as const;
export type Currency = (typeof SUPPORTED_CURRENCIES)[number];

import { Transfers1766016000000 } from './1766016000000-transfers';

/**
 * Ordered list of all migrations (explicit, so it works under ts-jest and in
 * dist).
 */
export const migrations: (new () => import('typeorm').MigrationInterface)[] = [
  Transfers1766016000000,
];

import { Notifications1766361600000 } from './1766361600000-notifications';

/**
 * Ordered list of all migrations (explicit, so it works under ts-jest and in
 * dist).
 */
export const migrations: (new () => import('typeorm').MigrationInterface)[] = [
  Notifications1766361600000,
];

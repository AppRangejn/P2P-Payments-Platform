/**
 * Ordered list of all migrations (explicit, so it works under ts-jest and in
 * dist). The transfer tables arrive with the persistence sub-step.
 */
export const migrations: (new () => import('typeorm').MigrationInterface)[] =
  [];

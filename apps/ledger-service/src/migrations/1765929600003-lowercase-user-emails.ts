import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Emails are matched case-insensitively from now on (DTOs lower-case them).
 * Existing rows are lower-cased so old mixed-case accounts keep working. The
 * existing UNIQUE("email") makes this fail loudly (instead of merging
 * accounts) if two accounts differ only by case: resolve those by hand.
 */
export class LowercaseUserEmails1765929600003 implements MigrationInterface {
  name = 'LowercaseUserEmails1765929600003';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`UPDATE "users" SET "email" = lower("email")
                   WHERE "email" <> lower("email")`);
  }

  async down(): Promise<void> {
    // Original casing is not recoverable and lower-case is still valid.
  }
}

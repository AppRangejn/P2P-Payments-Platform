import { MigrationInterface, QueryRunner } from 'typeorm';
import { normalizeEmail } from '../auth/normalize-email';

const PAGE = 1000;

/** `UPDATE ... RETURNING` comes back as `[rows, count]` from TypeORM's pg driver. */
function returned(result: unknown): unknown[] {
  return Array.isArray(result) &&
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number'
    ? (result[0] as unknown[])
    : (result as unknown[]);
}

/**
 * Emails are matched case-insensitively from now on (DTOs normalise them with
 * `normalizeEmail`). Stored emails get the SAME normal form, computed with the
 * same JS function rather than SQL lower(): the two disagree outside ASCII,
 * and a stored value the DTOs can never produce would lock the user out.
 *
 * It must never stop ledger from starting and never merge or delete accounts.
 * If the normal form is already taken (two accounts that differ only by case,
 * possible because registration used to be case-sensitive), the row is left
 * unchanged and its id is logged: an account that already has the normal form
 * keeps it, otherwise the first id (in id order) claims it, and the others stay
 * unreachable through login (which normalises its input) until
 * an operator decides what to do (merge, rename, or contact the owner).
 * Idempotent: a second run changes nothing.
 */
export class LowercaseUserEmails1765929600003 implements MigrationInterface {
  name = 'LowercaseUserEmails1765929600003';

  async up(q: QueryRunner): Promise<void> {
    const skipped: string[] = [];
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const page: Array<{ id: string; email: string }> = await q.query(
        `SELECT id, email FROM "users" WHERE id > $1 ORDER BY id LIMIT $2`,
        [after, PAGE],
      );
      if (page.length === 0) break;
      for (const user of page) {
        const wanted = normalizeEmail(user.email);
        if (wanted === user.email) continue;
        // The NOT EXISTS guard makes the unique constraint a non-event here.
        const done = returned(
          await q.query(
            `UPDATE "users" SET "email" = $2
              WHERE id = $1
                AND NOT EXISTS (SELECT 1 FROM "users" WHERE "email" = $2)
              RETURNING id`,
            [user.id, wanted],
          ),
        );
        if (done.length === 0) skipped.push(user.id);
      }
      after = page[page.length - 1].id;
    }
    if (skipped.length > 0) {
      // Ids only: the addresses are personal data.
      console.warn(
        `[migration] ${skipped.length} user email(s) were not lower-cased because the ` +
          `normal form belongs to another account (case-only duplicates). ` +
          `Resolve by hand. User ids: ${skipped.join(', ')}`,
      );
    }
  }

  async down(): Promise<void> {
    // Original casing is not recoverable and lower-case is still valid.
  }
}

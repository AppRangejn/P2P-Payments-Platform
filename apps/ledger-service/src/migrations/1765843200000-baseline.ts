import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Baseline: the schema the starter code used to create through
 * `synchronize: true` (users + naive wallets).
 *
 * Every statement is idempotent (IF NOT EXISTS) because databases that were
 * created by `synchronize` already contain these tables; for them this
 * migration is a no-op that only records the baseline. Auth tables stay as
 * they are (spec §3.3.1: no rewrite of the auth module).
 */
export class Baseline1765843200000 implements MigrationInterface {
  name = 'Baseline1765843200000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE IF NOT EXISTS "users" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "email" character varying NOT NULL,
        "passwordHash" character varying NOT NULL,
        "refreshTokenHash" character varying,
        "role" character varying NOT NULL DEFAULT 'user',
        CONSTRAINT "PK_users_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_users_email" UNIQUE ("email")
      )`);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "wallets" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "ownerId" uuid NOT NULL,
        "currency" character varying NOT NULL DEFAULT 'USD',
        "balance" numeric(18,2) NOT NULL DEFAULT 0,
        CONSTRAINT "PK_wallets_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_wallets_owner" FOREIGN KEY ("ownerId")
          REFERENCES "users"("id")
      )`);
    // Ownership lookups (list my wallets) must not scan the table.
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_wallets_owner" ON "wallets" ("ownerId")`,
    );
  }

  public async down(): Promise<void> {
    // Intentionally irreversible: dropping users/wallets would destroy data.
    throw new Error('Baseline migration cannot be reverted');
  }
}

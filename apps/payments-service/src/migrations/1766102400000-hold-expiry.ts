import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The hold lifetime is part of the hold request that ledger hashes for
 * idempotency. Storing it per transfer keeps every retry byte-identical even
 * if HOLD_EXPIRES_SECONDS changes between a timed-out attempt and its retry
 * (otherwise ledger answers 422 and a real hold would be orphaned).
 */
export class HoldExpiry1766102400000 implements MigrationInterface {
  name = 'HoldExpiry1766102400000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE "transfers"
        ADD COLUMN "hold_expires_seconds" integer,
        ADD CONSTRAINT "ck_transfers_hold_expiry"
          CHECK ("hold_expires_seconds" IS NULL
                 OR "hold_expires_seconds" BETWEEN 30 AND 3600)`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "transfers" DROP COLUMN "hold_expires_seconds"`);
  }
}

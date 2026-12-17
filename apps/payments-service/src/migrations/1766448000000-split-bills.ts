import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Split Bill (ADR 0013): a bill is bookkeeping over ordinary transfers.
 *
 * - `split_bills` is idempotent per (initiator, key) like `transfers`.
 * - `split_shares` holds what each participant owes, in minor units.
 * - `transfers.split_share_id` links a share payment to its transfer. The
 *   partial unique index allows ONE non-failed transfer per share: two
 *   parallel payments with different keys cannot both charge the participant,
 *   and a FAILED transfer frees the share for another attempt.
 *
 * Value lists in CHECKs are written out on purpose (a migration keeps its
 * meaning when the domain code changes).
 */
export class SplitBills1766448000000 implements MigrationInterface {
  name = 'SplitBills1766448000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE "split_bills" (
        "id" uuid PRIMARY KEY,
        "initiator_id" uuid NOT NULL,
        -- From the verified access token; the payee of every share payment.
        "initiator_email" text NOT NULL,
        "idempotency_key" text NOT NULL,
        "request_hash" text NOT NULL,
        "currency" text NOT NULL,
        "total_minor" bigint NOT NULL,
        "title" text,
        "due_at" timestamptz,
        "status" text NOT NULL DEFAULT 'PENDING',
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "uq_split_bills_initiator_key" UNIQUE ("initiator_id", "idempotency_key"),
        CONSTRAINT "ck_split_bills_total" CHECK ("total_minor" > 0),
        CONSTRAINT "ck_split_bills_currency" CHECK ("currency" IN ('USD', 'EUR', 'UAH')),
        CONSTRAINT "ck_split_bills_status"
          CHECK ("status" IN ('PENDING', 'PARTIALLY_PAID', 'SETTLED')),
        CONSTRAINT "ck_split_bills_title" CHECK ("title" IS NULL OR char_length("title") <= 80)
      )`);
    await q.query(`
      CREATE INDEX "ix_split_bills_initiator_created"
        ON "split_bills" ("initiator_id", "created_at" DESC, "id" DESC)`);

    await q.query(`
      CREATE TABLE "split_shares" (
        "id" uuid PRIMARY KEY,
        "bill_id" uuid NOT NULL REFERENCES "split_bills" ("id"),
        -- Order given by the initiator: the equal-split remainder rule is
        -- defined by it, so it must survive a read.
        "position" smallint NOT NULL,
        "participant_user_id" uuid NOT NULL,
        "participant_email" text NOT NULL,
        "amount_minor" bigint NOT NULL,
        "status" text NOT NULL DEFAULT 'UNPAID',
        "paid_at" timestamptz,
        "reminders_sent" integer NOT NULL DEFAULT 0,
        "next_reminder_at" timestamptz,
        CONSTRAINT "uq_split_shares_participant" UNIQUE ("bill_id", "participant_user_id"),
        CONSTRAINT "ck_split_shares_amount" CHECK ("amount_minor" > 0),
        CONSTRAINT "ck_split_shares_status" CHECK ("status" IN ('UNPAID', 'PAID')),
        CONSTRAINT "ck_split_shares_paid_at"
          CHECK (("status" = 'PAID') = ("paid_at" IS NOT NULL)),
        CONSTRAINT "ck_split_shares_reminders" CHECK ("reminders_sent" >= 0)
      )`);
    await q.query(`
      CREATE INDEX "ix_split_shares_participant"
        ON "split_shares" ("participant_user_id", "bill_id")`);
    await q.query(
      `CREATE INDEX "ix_split_shares_bill" ON "split_shares" ("bill_id")`,
    );
    // Reminder worker: only unpaid shares that still have a reminder due.
    await q.query(`
      CREATE INDEX "ix_split_shares_reminder_due"
        ON "split_shares" ("next_reminder_at") WHERE "status" = 'UNPAID'`);

    await q.query(`
      ALTER TABLE "transfers"
        ADD COLUMN "split_share_id" uuid REFERENCES "split_shares" ("id")`);
    await q.query(`
      CREATE UNIQUE INDEX "uq_transfers_live_share"
        ON "transfers" ("split_share_id")
        WHERE "split_share_id" IS NOT NULL AND "state" <> 'FAILED'`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX "uq_transfers_live_share"`);
    await q.query(`ALTER TABLE "transfers" DROP COLUMN "split_share_id"`);
    await q.query(`DROP TABLE "split_shares"`);
    await q.query(`DROP TABLE "split_bills"`);
  }
}

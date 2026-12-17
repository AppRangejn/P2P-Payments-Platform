import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Split Bill feed items (ADR 0013). They belong to a bill, not to a transfer,
 * so `transfer_id` becomes optional and `bill_id` is new; a CHECK keeps every
 * row pointing at exactly one of them. The type list is written out in full
 * (a migration keeps its meaning when the domain code changes).
 */
export class SplitActivity1766534400000 implements MigrationInterface {
  name = 'SplitActivity1766534400000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "activity_items" ADD COLUMN "bill_id" uuid`);
    await q.query(
      `ALTER TABLE "activity_items" ALTER COLUMN "transfer_id" DROP NOT NULL`,
    );
    await q.query(
      `ALTER TABLE "activity_items" DROP CONSTRAINT "activity_items_type_check"`,
    );
    await q.query(`
      ALTER TABLE "activity_items" ADD CONSTRAINT "activity_items_type_check"
        CHECK ("type" IN ('transfer.created', 'transfer.completed',
                          'transfer.failed', 'transfer.received',
                          'split.requested', 'split.paid',
                          'split.settled', 'split.overdue'))`);
    await q.query(`
      ALTER TABLE "activity_items" ADD CONSTRAINT "ck_activity_subject"
        CHECK (("transfer_id" IS NULL) <> ("bill_id" IS NULL))`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DELETE FROM "activity_items" WHERE "type" LIKE 'split.%'`);
    await q.query(
      `ALTER TABLE "activity_items" DROP CONSTRAINT "ck_activity_subject"`,
    );
    await q.query(
      `ALTER TABLE "activity_items" DROP CONSTRAINT "activity_items_type_check"`,
    );
    await q.query(`
      ALTER TABLE "activity_items" ADD CONSTRAINT "activity_items_type_check"
        CHECK ("type" IN ('transfer.created', 'transfer.completed',
                          'transfer.failed', 'transfer.received'))`);
    await q.query(
      `ALTER TABLE "activity_items" ALTER COLUMN "transfer_id" SET NOT NULL`,
    );
    await q.query(`ALTER TABLE "activity_items" DROP COLUMN "bill_id"`);
  }
}

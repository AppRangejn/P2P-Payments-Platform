import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Stores the W3C trace context of the request that created a transfer
 * (ADR 0008). The saga runs in a background worker without a request, so this
 * column is the only link that lets every saga step, ledger call and event
 * join the original trace. Nullable: transfers created before this migration
 * (or without tracing) simply start a fresh trace per step.
 */
export class TransferTraceparent1766275200000 implements MigrationInterface {
  name = 'TransferTraceparent1766275200000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "transfers" ADD COLUMN "traceparent" text`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "transfers" DROP COLUMN "traceparent"`);
  }
}

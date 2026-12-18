import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds the failure reason `retries_exhausted` (attempt budget used up before
 * the saga deadline). Before this, that case was recorded as
 * `deadline_exceeded`, which hid whether ledger was slow or unreachable.
 * Existing rows keep their reason: nothing is rewritten.
 */
const REASONS = [
  'risk_limit_exceeded',
  'daily_limit_exceeded',
  'recipient_unavailable',
  'quote_unavailable',
  'quote_expired',
  'insufficient_funds',
  'source_wallet_unavailable',
  'currency_mismatch',
  'fx_mismatch',
  'hold_expired',
  'deadline_exceeded',
  'ledger_rejected',
  'internal_error',
];
const list = (values: string[]) => values.map((v) => `'${v}'`).join(', ');

export class RetriesExhaustedReason1766534400000 implements MigrationInterface {
  name = 'RetriesExhaustedReason1766534400000';

  async up(q: QueryRunner): Promise<void> {
    await this.replace(q, [...REASONS, 'retries_exhausted']);
  }

  async down(q: QueryRunner): Promise<void> {
    // Map the new value back first so the narrower constraint can be added.
    await q.query(
      `UPDATE "transfers" SET "failure_reason" = 'deadline_exceeded'
        WHERE "failure_reason" = 'retries_exhausted'`,
    );
    await this.replace(q, REASONS);
  }

  private async replace(q: QueryRunner, reasons: string[]): Promise<void> {
    await q.query(
      `ALTER TABLE "transfers" DROP CONSTRAINT "ck_transfers_reason"`,
    );
    await q.query(
      `ALTER TABLE "transfers" ADD CONSTRAINT "ck_transfers_reason"
         CHECK ("failure_reason" IS NULL OR "failure_reason" IN (${list(reasons)}))`,
    );
  }
}

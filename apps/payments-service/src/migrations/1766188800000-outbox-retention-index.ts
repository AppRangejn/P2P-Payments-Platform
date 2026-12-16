import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Index for the retention job that deletes old published outbox rows
 * (src/retention). Partial: unpublished rows are covered by
 * ix_outbox_unpublished and never deleted.
 */
export class OutboxRetentionIndex1766188800000 implements MigrationInterface {
  name = 'OutboxRetentionIndex1766188800000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE INDEX "ix_outbox_published"
        ON "outbox" ("published_at") WHERE "published_at" IS NOT NULL`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX "ix_outbox_published"`);
  }
}

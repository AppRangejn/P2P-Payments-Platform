import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Notifications schema (ADR 0009).
 *
 * `processed_events` is the consumer's dedupe table (invariant 6): the event
 * id is inserted in the SAME transaction as the feed rows, so a redelivered
 * event (at-least-once) has exactly one effect.
 *
 * `activity_items` is the user's feed. `id` (bigserial) is the cursor for REST
 * paging and for WebSocket `resume`: it is monotonic per insert, which is
 * enough because a client only asks "what is newer than the last id I saw".
 * UNIQUE (event_id, user_id) is a second line of defence behind the dedupe
 * table, and lets one event produce a row per affected user (owner and
 * recipient of a transfer).
 */
export class Notifications1766361600000 implements MigrationInterface {
  name = 'Notifications1766361600000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE "processed_events" (
        "event_id" uuid PRIMARY KEY,
        "topic" text NOT NULL,
        "processed_at" timestamptz NOT NULL DEFAULT now()
      )`);
    // Retention scans by age.
    await q.query(
      `CREATE INDEX "ix_processed_events_at" ON "processed_events" ("processed_at")`,
    );
    await q.query(`
      CREATE TABLE "activity_items" (
        "id" bigserial PRIMARY KEY,
        "user_id" uuid NOT NULL,
        "type" text NOT NULL
          CHECK ("type" IN ('transfer.created', 'transfer.completed',
                            'transfer.failed', 'transfer.received')),
        "transfer_id" uuid NOT NULL,
        "event_id" uuid NOT NULL,
        "payload" jsonb NOT NULL,
        "occurred_at" timestamptz NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "uq_activity_event_user" UNIQUE ("event_id", "user_id")
      )`);
    // Feed paging (newest first) and catch-up (id > cursor), optionally by type.
    await q.query(
      `CREATE INDEX "ix_activity_user_id" ON "activity_items" ("user_id", "id" DESC)`,
    );
    await q.query(
      `CREATE INDEX "ix_activity_user_type_id" ON "activity_items" ("user_id", "type", "id" DESC)`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "activity_items"`);
    await q.query(`DROP TABLE "processed_events"`);
  }
}

import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Persistence of the transfer saga (ADR 0004) and the transactional outbox
 * (ADR 0001).
 *
 * The value lists in the CHECK constraints are written out here on purpose:
 * a migration must keep its meaning when the domain code changes later (a new
 * state or reason needs a new migration, not a silent edit of this one).
 */
export class Transfers1766016000000 implements MigrationInterface {
  name = 'Transfers1766016000000';

  async up(q: QueryRunner): Promise<void> {
    const states = [
      'CREATED',
      'RISK_CHECKED',
      'RESOLVED',
      'HOLDING',
      'HELD',
      'CAPTURING',
      'COMPENSATING',
      'COMPLETED',
      'FAILED',
    ];
    const reasons = [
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
    const currencies = ['USD', 'EUR', 'UAH'];
    const list = (values: string[]) => values.map((v) => `'${v}'`).join(', ');

    await q.query(`
      CREATE TABLE "transfers" (
        "id" uuid PRIMARY KEY,
        "owner_id" uuid NOT NULL,
        -- Idempotency (invariant 5): a duplicate (owner, key) cannot insert.
        "idempotency_key" text NOT NULL,
        "request_hash" text NOT NULL,
        "correlation_id" uuid NOT NULL,
        "from_wallet_id" uuid NOT NULL,
        "to_identifier" text NOT NULL,
        -- Money: integer minor units (invariant 4); strings in JSON.
        "amount_minor" bigint NOT NULL,
        "currency" text NOT NULL,
        "to_currency" text NOT NULL,
        -- Filled by saga steps: recipient resolution and the FX quote.
        "recipient_user_id" uuid,
        "recipient_account_id" uuid,
        "credit_minor" bigint,
        "fx_rate" text,
        "quote_expires_at" timestamptz,
        "state" text NOT NULL DEFAULT 'CREATED',
        "failure_reason" text,
        -- Retry bookkeeping of the current step (retry_pending is derived).
        "attempts" integer NOT NULL DEFAULT 0,
        "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
        -- Worker lease: a crashed worker's claim expires by itself.
        "locked_until" timestamptz,
        -- Optimistic concurrency of saga updates.
        "version" integer NOT NULL DEFAULT 0,
        "deadline_at" timestamptz NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "uq_transfers_owner_key" UNIQUE ("owner_id", "idempotency_key"),
        CONSTRAINT "ck_transfers_amount_positive" CHECK ("amount_minor" > 0),
        CONSTRAINT "ck_transfers_credit_positive"
          CHECK ("credit_minor" IS NULL OR "credit_minor" > 0),
        CONSTRAINT "ck_transfers_currency" CHECK ("currency" IN (${list(currencies)})),
        CONSTRAINT "ck_transfers_to_currency" CHECK ("to_currency" IN (${list(currencies)})),
        CONSTRAINT "ck_transfers_state" CHECK ("state" IN (${list(states)})),
        CONSTRAINT "ck_transfers_reason"
          CHECK ("failure_reason" IS NULL OR "failure_reason" IN (${list(reasons)})),
        -- A failed transfer always says why.
        CONSTRAINT "ck_transfers_failed_has_reason"
          CHECK ("state" <> 'FAILED' OR "failure_reason" IS NOT NULL),
        CONSTRAINT "ck_transfers_attempts" CHECK ("attempts" >= 0)
      )`);
    // Worker claim: only open transfers, ordered by due time.
    await q.query(`
      CREATE INDEX "ix_transfers_due"
        ON "transfers" ("next_attempt_at")
        WHERE "state" NOT IN ('COMPLETED', 'FAILED')`);
    await q.query(`
      CREATE INDEX "ix_transfers_owner_created"
        ON "transfers" ("owner_id", "created_at" DESC)`);

    // One row per saga step attempt: audit trail and step timings.
    await q.query(`
      CREATE TABLE "transfer_steps" (
        "id" bigserial PRIMARY KEY,
        "transfer_id" uuid NOT NULL REFERENCES "transfers" ("id"),
        "step" text NOT NULL,
        "attempt" integer NOT NULL,
        "outcome" text NOT NULL,
        "error_code" text,
        "started_at" timestamptz NOT NULL,
        "finished_at" timestamptz NOT NULL
      )`);
    await q.query(`
      CREATE INDEX "ix_transfer_steps_transfer"
        ON "transfer_steps" ("transfer_id", "started_at")`);

    // Same shape as ledger's outbox so the relay is the same pattern.
    await q.query(`
      CREATE TABLE "outbox" (
        "id" bigserial PRIMARY KEY,
        "event_id" uuid NOT NULL UNIQUE,
        "topic" text NOT NULL,
        "message_key" text NOT NULL,
        "type" text NOT NULL,
        "schema_version" integer NOT NULL,
        "payload" jsonb NOT NULL,
        "headers" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "published_at" timestamptz
      )`);
    await q.query(`
      CREATE INDEX "ix_outbox_unpublished"
        ON "outbox" ("id") WHERE "published_at" IS NULL`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "outbox"`);
    await q.query(`DROP TABLE "transfer_steps"`);
    await q.query(`DROP TABLE "transfers"`);
  }
}

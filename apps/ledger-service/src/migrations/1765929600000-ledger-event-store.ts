import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Event store + synchronous projections of the ledger (ADR 0003).
 *
 * Migrations are frozen history: constants below are copied on purpose and
 * must not import application code that may change later.
 *
 * Defence in depth: the application checks every invariant before commit,
 * and the database enforces the critical ones independently:
 * - `events` and `postings` are append-only (triggers reject UPDATE/DELETE/TRUNCATE);
 * - every journal entry sums to zero per currency (deferred constraint
 *   trigger, checked at COMMIT, so a buggy code path cannot commit money
 *   created from nothing);
 * - a user account can never have negative available money (CHECK);
 * - one stream version per account (UNIQUE), one user wallet per currency.
 */
const CURRENCIES = ['USD', 'EUR', 'UAH'];
// Hot system accounts are split into shards so that deposits/withdrawals of
// different wallets do not all queue on one locked row.
const SYSTEM_SHARDS = 8;
const SYSTEM_KINDS = ['external', 'fx'];

export class LedgerEventStore1765929600000 implements MigrationInterface {
  name = 'LedgerEventStore1765929600000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE "account_balances" (
        "account_id" uuid PRIMARY KEY,
        "kind" text NOT NULL CHECK ("kind" IN ('user', 'external', 'fx')),
        "code" text UNIQUE,
        "owner_id" uuid CONSTRAINT "fk_account_owner" REFERENCES "users"("id"),
        "currency" text NOT NULL CHECK ("currency" IN ('USD', 'EUR', 'UAH')),
        "status" text NOT NULL DEFAULT 'active'
          CHECK ("status" IN ('active', 'blocked')),
        "posted_minor" bigint NOT NULL DEFAULT 0,
        "held_minor" bigint NOT NULL DEFAULT 0 CHECK ("held_minor" >= 0),
        "available_minor" bigint
          GENERATED ALWAYS AS ("posted_minor" - "held_minor") STORED,
        "stream_version" bigint NOT NULL CHECK ("stream_version" >= 1),
        "last_position" bigint NOT NULL DEFAULT 0,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "ck_account_owner_kind"
          CHECK (("kind" = 'user') = ("owner_id" IS NOT NULL)),
        CONSTRAINT "ck_account_code_kind"
          CHECK (("kind" = 'user') = ("code" IS NULL)),
        CONSTRAINT "ck_user_available_non_negative"
          CHECK ("kind" <> 'user' OR "posted_minor" - "held_minor" >= 0)
      )`);
    // Target of the postings (account_id, currency) FK: a posting can only
    // be in its account's currency, enforced by the database.
    await q.query(`
      ALTER TABLE "account_balances"
        ADD CONSTRAINT "uq_account_currency" UNIQUE ("account_id", "currency")`);
    // One wallet per (owner, currency); also serves "list my wallets"
    // (leading column owner_id). System accounts have owner NULL.
    await q.query(`
      CREATE UNIQUE INDEX "uq_account_owner_currency"
        ON "account_balances" ("owner_id", "currency")`);

    await q.query(`
      CREATE TABLE "events" (
        "global_position" bigserial PRIMARY KEY,
        "event_id" uuid NOT NULL UNIQUE,
        "stream_id" uuid NOT NULL REFERENCES "account_balances"("account_id"),
        "stream_version" bigint NOT NULL CHECK ("stream_version" >= 1),
        "type" text NOT NULL,
        "schema_version" integer NOT NULL CHECK ("schema_version" >= 1),
        "payload" jsonb NOT NULL,
        "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "occurred_at" timestamptz NOT NULL DEFAULT now(),
        -- Writing transaction id: async readers only consume rows with
        -- tx_id < pg_snapshot_xmin(pg_current_snapshot()), so a slower
        -- transaction that commits a lower global_position later is not skipped.
        "tx_id" xid8 NOT NULL DEFAULT pg_current_xact_id(),
        CONSTRAINT "uq_events_stream_version" UNIQUE ("stream_id", "stream_version")
      )`);

    await q.query(`
      CREATE TABLE "postings" (
        "global_position" bigint PRIMARY KEY
          REFERENCES "events"("global_position"),
        "entry_id" uuid NOT NULL,
        "account_id" uuid NOT NULL,
        "currency" text NOT NULL,
        "amount_minor" bigint NOT NULL CHECK ("amount_minor" <> 0),
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "fk_posting_account_currency" FOREIGN KEY ("account_id", "currency")
          REFERENCES "account_balances" ("account_id", "currency")
      )`);
    // Account statement with keyset pagination (no OFFSET scans).
    await q.query(`
      CREATE INDEX "ix_postings_account_position"
        ON "postings" ("account_id", "global_position" DESC)`);
    // Per-entry checks (deferred trigger below, reconciliation).
    await q.query(
      `CREATE INDEX "ix_postings_entry" ON "postings" ("entry_id")`,
    );

    await q.query(`
      CREATE TABLE "holds" (
        "hold_id" uuid PRIMARY KEY,
        "account_id" uuid NOT NULL REFERENCES "account_balances"("account_id"),
        "amount_minor" bigint NOT NULL CHECK ("amount_minor" > 0),
        "status" text NOT NULL
          CHECK ("status" IN ('active', 'released', 'expired', 'captured')),
        "reference" text NOT NULL,
        "expires_at" timestamptz NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "closed_at" timestamptz
      )`);
    // Loading the open holds of a locked account; partial = stays small.
    await q.query(`
      CREATE INDEX "ix_holds_account_active"
        ON "holds" ("account_id") WHERE "status" = 'active'`);
    // Expiry job: "active holds whose deadline passed".
    await q.query(`
      CREATE INDEX "ix_holds_expiry_active"
        ON "holds" ("expires_at") WHERE "status" = 'active'`);

    await q.query(`
      CREATE TABLE "processed_commands" (
        "scope" text NOT NULL,
        "idempotency_key" text NOT NULL,
        "request_hash" text NOT NULL,
        "response_status" integer,
        -- json, not jsonb: keeps the stored response byte-identical (jsonb
        -- reorders keys), so a replay is indistinguishable from the original.
        "response_body" json,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("scope", "idempotency_key")
      )`);
    // Retention cleanup of old keys.
    await q.query(`
      CREATE INDEX "ix_processed_commands_created"
        ON "processed_commands" ("created_at")`);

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

    // --- append-only guards -------------------------------------------------
    await q.query(`
      CREATE FUNCTION "ledger_reject_mutation"() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION '% is append-only (% rejected)', TG_TABLE_NAME, TG_OP
          USING ERRCODE = 'P0001';
      END
      $$`);
    for (const table of ['events', 'postings']) {
      await q.query(`
        CREATE TRIGGER "${table}_no_update_delete"
          BEFORE UPDATE OR DELETE ON "${table}"
          FOR EACH ROW EXECUTE FUNCTION "ledger_reject_mutation"()`);
      await q.query(`
        CREATE TRIGGER "${table}_no_truncate"
          BEFORE TRUNCATE ON "${table}"
          FOR EACH STATEMENT EXECUTE FUNCTION "ledger_reject_mutation"()`);
    }

    // --- double entry enforced by the database at COMMIT ---------------------
    await q.query(`
      CREATE FUNCTION "ledger_assert_entry_balanced"() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM "postings"
          WHERE "entry_id" = NEW."entry_id"
          GROUP BY "currency"
          HAVING SUM("amount_minor") <> 0
        ) THEN
          RAISE EXCEPTION 'journal entry % is not balanced', NEW."entry_id"
            USING ERRCODE = '23514';
        END IF;
        RETURN NULL;
      END
      $$`);
    await q.query(`
      CREATE CONSTRAINT TRIGGER "postings_entry_balanced"
        AFTER INSERT ON "postings"
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION "ledger_assert_entry_balanced"()`);

    // --- system accounts (one stream each, opened by an event) --------------
    for (const currency of CURRENCIES) {
      for (const kind of SYSTEM_KINDS) {
        for (let shard = 0; shard < SYSTEM_SHARDS; shard++) {
          const [{ account_id: accountId }] = await q.query(
            `INSERT INTO "account_balances"
               ("account_id", "kind", "code", "owner_id", "currency", "stream_version")
             VALUES (gen_random_uuid(), $1, $2, NULL, $3, 1)
             RETURNING "account_id"`,
            [kind, `${kind}:${currency}:${shard}`, currency],
          );
          const [{ global_position: position }] = await q.query(
            `INSERT INTO "events"
               ("event_id", "stream_id", "stream_version", "type",
                "schema_version", "payload", "metadata")
             VALUES (gen_random_uuid(), $1, 1, 'AccountOpened', 1, $2, $3)
             RETURNING "global_position"`,
            [
              accountId,
              JSON.stringify({ accountId, kind, currency, ownerId: null }),
              JSON.stringify({ actor: { type: 'system', id: 'migration' } }),
            ],
          );
          await q.query(
            `UPDATE "account_balances" SET "last_position" = $2
             WHERE "account_id" = $1`,
            [accountId, position],
          );
        }
      }
    }
  }

  public async down(): Promise<void> {
    // Dropping the event store would destroy the ledger's source of truth.
    throw new Error('LedgerEventStore migration cannot be reverted');
  }
}

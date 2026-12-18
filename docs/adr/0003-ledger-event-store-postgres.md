# 0003. Ledger: event store on Postgres, double-entry postings, synchronous balance projection

- Status: accepted
- Date: 2026-12-15
- Spec: §2 (Event Store), §3.3.1, §4.2 Ledger, §4.3, §5, §6

## Context

The starter keeps a mutable `wallets.balance` column (now made race-safe as an
interim fix, F1). The spec requires: event sourcing as the primary storage of
wallet state, double entry with "debits = credits" on every operation, balances
as a projection that can be rebuilt and reconciled, holds, an admin event log
per wallet, a global reconciliation endpoint, event schema versioning, and no
lost or duplicated money under concurrency.

## Options considered

1. **EventStoreDB / KurrentDB** — purpose-built streams and subscriptions. But
   another stateful system to run, and no shared transaction with the
   projection, idempotency records and the outbox: each of those would need its
   own consistency mechanism.
2. **Own append-only table in the ledger's Postgres** — events, projections,
   idempotency records and the outbox commit **in one local transaction**.
   Mature tooling, one backup, indexes and constraints we control.

## Decision

Option 2.

### Accounts and streams

- One **stream per account**: user wallets (`owner + currency`) and **system
  accounts** per currency: `external:<CUR>` (money entering or leaving the
  system: mock deposits and withdrawals) and `fx:<CUR>` (conversion pool).
  System accounts may go negative; user accounts may not.
- Every money movement is a **journal entry** (`entryId`) made of postings on
  two or more accounts, one event per affected account, all in the same DB
  transaction. Cross-currency transfer example: sender −100 USD, `fx:USD`
  +100 USD, `fx:EUR` −92 EUR, receiver +92 EUR. The sum is 0 **per currency**
  within the entry, and that is asserted in code before commit.

### Tables (schema `ledger`)

- `events`: `global_position bigserial PK`, `event_id uuid UNIQUE`,
  `stream_id`, `stream_version`, `type`, `schema_version`, `payload jsonb`,
  `metadata jsonb` (`entryId`, `correlationId`, `causationId`, `traceparent`,
  actor), `occurred_at`. `UNIQUE (stream_id, stream_version)`. Append-only is
  enforced, not just promised: a trigger rejects `UPDATE`/`DELETE`, and the app
  role has no `UPDATE`/`DELETE` grant on the table.
- `postings` (synchronous projection): `entry_id`, `account_id`, `currency`,
  `amount_minor bigint` (signed), `global_position`. Indexed on `entry_id` and
  on `(account_id, global_position)`.
- `account_balances` (synchronous projection, the "materialised balance"):
  `account_id PK`, `owner_id`, `currency`, `posted_minor`, `held_minor`,
  `available_minor` (generated: posted − held), `status` (active/blocked),
  `stream_version`, `last_position`. Index on `(owner_id, currency)` UNIQUE,
  which also fixes the duplicate-wallet race in `getOrCreateForUser`.
- `holds`: `hold_id PK`, `account_id`, `amount_minor`, `status`, `expires_at`,
  `reference` (transfer id). Index on `(status, expires_at)` for the expiry job.
- `processed_commands`: `command_key PK` (idempotency key of the calling saga
  step), request hash, stored response.
- `outbox`: integration events waiting for the Kafka relay (ADR 0001).

### Write path (one DB transaction per command)

1. Idempotency: insert `processed_commands`. On conflict, return the stored
   response (same hash) or 422 (different payload).
2. Lock the affected `account_balances` rows with `SELECT … FOR UPDATE` **in
   ascending `account_id` order** (no deadlocks), with a bounded
   `lock_timeout` (→ 409), the pattern already proven by F1. The
   `(stream_id, stream_version)` constraint is a second, independent guard
   against concurrent writers.
3. Check invariants: ownership, status, `available ≥ amount` (holds included),
   postings per currency sum to 0.
4. Append events, update `postings`, `account_balances` and `holds`, write
   `outbox` rows, commit.

### Holds (no postings until captured)

`HoldPlaced` raises `held_minor`: the money becomes unavailable but is not yet
moved. `HoldReleased` / `HoldExpired` lower it. `HoldCaptured` lowers it and,
in the same entry, records the debit and credit postings. Every hold has an
`expires_at` that is longer than the saga deadline, and a background job
expires stale holds, so a crashed orchestrator cannot freeze money forever.

### Event catalogue v1 (internal, per account stream)

`AccountOpened`, `AccountBlocked`, `AccountUnblocked`, `MoneyDeposited`,
`MoneyWithdrawn`, `AccountDebited`, `AccountCredited` (transfer/FX legs),
`HoldPlaced`, `HoldReleased`, `HoldExpired`, `HoldCaptured`.
Internal events are not the integration contract. The outbox publishes one
integration event, `BalanceChanged` (one per touched user account, system
accounts stay internal), on `ledger.events.v1`; transfer-level events come from
payments (`payments.events.v1`).

### Read side (CQRS)

- The **decision state** (`account_balances`) is updated synchronously in the
  write transaction. "Can I spend this?" must be strongly consistent, and the
  row doubles as a snapshot, so streams are never replayed on the hot path.
- **Query models** that may lag (per-user activity) live in notifications-service,
  fed by Kafka events. The admin event log reads the event store directly with
  keyset paging. A separate asynchronous projector with a checkpoint table was
  not needed and is not built.
- **Reconciliation** (admin endpoint; a scheduled job is not built): replay `events` into
  temporary balances and compare them with `account_balances`; check
  `SUM(amount_minor) = 0` per currency over a period and per `entry_id`; check
  that every active hold matches `held_minor`. The job reports mismatches and
  never auto-corrects.

### Money

Integer minor units (`bigint`), currency on every account and posting. In the
API, amounts are strings (`"150.00"`) or minor units. JS `number` is never
used for money. FX: the rate is a decimal string with one documented rounding
rule (floor to the target currency's minor unit), and the rate and
`quoteId` are stored in the entry metadata.

### Schema versioning

- Every event carries `schema_version`. Stored events are **never rewritten**.
- Readers run **upcasters** (`vN → vN+1`, chained) before applying an event,
  so projections and replays only ever see the latest shape.
- Prefer additive changes (new optional field with a default). A breaking change
  means a new version plus an upcaster. For integration events it also means a
  new topic (`*.v2`) published in parallel until consumers move.
- Consumers are tolerant readers and ignore unknown fields.

### Migration from the starter

- Switch from `synchronize: true` to TypeORM migrations.
- For every existing wallet: `AccountOpened`, plus an opening-balance entry
  (`external:<CUR>` → wallet) when its balance is greater than 0. After that the
  `balance` column is no longer written.
- `GET /wallets` and `GET /wallets/:id` keep the `balance` field (a string, now
  derived from the projection) and add `available`, `held` and `currency`.
- `deposit`/`withdraw` remain as **mock bank-rail** endpoints (owner only)
  posting against `external:<CUR>`.
- Auth tables stay untouched.

## Consequences

- + The invariants are enforced by the database transaction and by
  constraints, not only by application code. Reconciliation is exact.
- + One storage system: events, the outbox and idempotency are consistent by
  construction.
- − The write throughput on one hot wallet is bounded by its row lock (this is
  acceptable: per-account serialisation is the point). Writes to different
  wallets scale independently.
- − The `events` table grows forever. Later: partition by `global_position`
  range and archive old partitions. Streams are never replayed on the hot path,
  so this doesn't affect latency.
- Breaking changes for clients are kept to the minimum and listed in the README
  ("API changes (breaking)"): amounts are decimal strings in major units, wallet
  responses gain `available` and `held`, and a busy wallet answers `409`.

## Amendment 2026-12-16: sharded system accounts

A single `external:<CUR>` or `fx:<CUR>` row would serialise every deposit,
withdrawal and FX leg in the system on one lock. System accounts are therefore
split into 8 shards per currency (`external:USD:0..7`, picked by a hash of the
wallet id; `SYSTEM_SHARDS` in `system-accounts.ts`). Money still sums to zero per
currency per entry; reconciliation sums over all shards.

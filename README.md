# P2P Ledger — wallets, transfers and split bills

Test assignment #6, built on top of a provided starter repository. Multi-currency wallets
on an event-sourced ledger, P2P transfers as an orchestrated saga, group bills (Split Bill), a live activity feed,
a BFF for the browser and a Next.js frontend. Money correctness comes first: every money operation is a balanced
journal entry, balances are projections of an append-only event log, and every mutating endpoint is idempotent.

This README is organised as: quick start, architecture, boundaries, technology choices, starter code, consistency,
saga and compensation, event versioning, indexes, tests, then the detailed notes per topic (Found issues first), and a
consolidated list of limitations at the end. Architecture decisions have ADRs in `docs/adr/` (0001–0014, all
accepted); the reasoning is repeated here where the spec asks for it.

## Quick start

```bash
docker compose up -d --build    # everything: 3 services + BFF + frontend, 3 Postgres, Kafka, Redis, Jaeger
docker compose ps               # wait until all are "healthy" (first build takes a few minutes)
```

`docker-compose up` works the same. Defaults in `docker-compose.yml` are for local development; each service's
`.env.example` is read by compose through `env_file` (a root `.env` is optional, see `.env.example`).
The ES256 key pairs are generated once by the `auth-keys-init` container into a volume; nothing secret is committed.

| URL (all bound to 127.0.0.1) | What |
|---|---|
| http://localhost:3000 | **frontend** (register, wallets, transfer, split bills, activity, admin) |
| http://localhost:3004/docs | **BFF** (the only API the browser uses) |
| http://localhost:3001/docs | ledger-service (auth, wallets, admin, `/internal/v1` for payments) |
| http://localhost:3002/docs | payments-service (transfers, split bills) |
| http://localhost:3003/docs | notifications-service (activity feed; WebSocket at `/ws`) |
| http://localhost:16686 | Jaeger UI (traces) |
| localhost:5433 / 5434 / 5435 | Postgres of ledger / payments / notifications |
| localhost:9094, 6379 | Kafka (host listener), Redis |

Use it: open the frontend, register two users, deposit into a wallet (a mock bank rail, spec §9), send a transfer
to the other user's email, create a split bill, and watch balances, transfer status and the feed update live.
The admin screen needs a user with the `admin` role. Chrome and Firefox accept `Secure` cookies on
`http://localhost` (Safari does not). Stop with `docker compose stop`; taking the stack down together with its
volumes deletes the databases and the generated keys.

Swagger UI has no auth of its own: it is on in compose and off by default when `NODE_ENV=production`
(`SWAGGER_ENABLED`, see "API docs (Swagger)").

## Architecture

```mermaid
flowchart LR
  B[Browser]
  FE["frontend<br/>Next.js :3000"]
  BFF["bff :3004<br/>session, CSRF, validation,<br/>WS tickets"]
  subgraph L["ledger-service :3001"]
    LS[HTTP API + event store]
    LDB[("ledger DB<br/>events, postings,<br/>projections, outbox")]
  end
  subgraph P["payments-service :3002"]
    PS[transfers + saga worker<br/>split bills]
    PDB[("payments DB<br/>transfers, steps,<br/>bills, outbox")]
  end
  subgraph N["notifications-service :3003"]
    NS[Kafka consumers<br/>feed + WebSocket]
    NDB[("notifications DB<br/>feed, dedupe")]
  end
  K{{"Kafka<br/>ledger.events.v1<br/>payments.events.v1"}}
  R[(Redis<br/>rate limits)]
  J[Jaeger<br/>OTLP traces]

  B -->|pages| FE
  FE -->|SSR fetch + cookies| BFF
  B -->|REST, httpOnly cookies| BFF
  B -. "WebSocket, single-use ticket" .-> NS
  BFF -->|user token| LS
  BFF -->|user token| PS
  BFF -->|user token| NS
  BFF -->|trace queries| J
  PS -->|"internal API, service token,<br/>circuit breaker, Idempotency-Key"| LS
  LS --- LDB
  PS --- PDB
  NS --- NDB
  LS -. outbox relay .-> K
  PS -. outbox relay .-> K
  K -. events .-> NS
  LS -.-> R
  PS -.-> R
  BFF -.-> R
  LS -.-> J
  PS -.-> J
  NS -.-> J
  BFF -.-> J
```

Solid arrows are synchronous HTTP, dotted arrows are asynchronous (Kafka events, the WebSocket, telemetry).

**Transaction boundaries.** Each service uses ordinary database transactions only; there is no XA.
- *ledger*: one command = one Postgres transaction: idempotency claim, row locks, decision, events, postings,
  balance projection, holds and outbox rows commit together or not at all.
- *payments*: one saga transition = one transaction (state change + `transfer_steps` row + outbox event); the
  ledger call happens outside any DB transaction and its result is written afterwards. A split-bill status
  change commits in the same transaction as the transfer's `COMPLETED`.
- *notifications*: dedupe row + feed row in one transaction, the Kafka offset is committed after it.
- Between services: HTTP calls driven by the saga, and events through the transactional outbox (at-least-once).

## Services and boundaries

| Service | Owns | Database | Talks to |
|---|---|---|---|
| ledger-service | users, auth tokens (ES256), accounts/wallets, event store, postings, holds, reconciliation, admin log | own Postgres | publishes `ledger.events.v1` |
| payments-service | transfers, the saga, FX quote and risk rules, split bills and reminders | own Postgres | calls ledger `/internal/v1` (service token); publishes `payments.events.v1` |
| notifications-service | activity feed, WebSocket push | own Postgres | consumes both topics; verifies BFF tickets |
| bff | browser session (httpOnly cookies), CSRF, input validation, rate limits, WS ticket, admin/Jaeger data | none (Redis for limits) | ledger, payments, notifications, Jaeger |
| frontend | UI only; Server Components fetch from the BFF, Client Components own forms and the socket | none | BFF only |

No service reads another service's database: each has its own connection settings and migrations. Shared
contracts (event schemas, DTO shapes) are duplicated per service on purpose, so each service builds and deploys
alone.

## Technology choices and reasoning

| Decision | Chosen | Alternatives considered | Why |
|---|---|---|---|
| Event store | **Own append-only Postgres table** in the ledger database (`events`, unique `(stream_id, stream_version)`) | EventStoreDB | Events, postings, balance projection, idempotency record and outbox row commit in **one local transaction**; with a separate event store each of them would need its own consistency mechanism. One system to run and back up; append-only is enforced by triggers and grants, not by convention. |
| Event broker | **Kafka (KRaft)** with a transactional outbox | RabbitMQ, Redis Streams | Per-key ordering (all events of one wallet or transfer in order), replay for rebuilt read models (feed), durable replicated log, consumer groups for scale. RabbitMQ deletes messages on ack and loses ordering with competing consumers; Redis Streams are memory-bound. Commands stay HTTP (timeout, retry, circuit breaker); Kafka carries facts. |
| Saga style | **Orchestrated** in payments-service | Choreography | See "Saga strategy and compensation". |
| API layer for the frontend | **Separate NestJS BFF** (REST) | GraphQL gateway (Apollo Federation), Next.js route handlers as BFF | Service credentials, session cookies, CSRF, rate limits, retries and circuit breakers live in one small service, away from SSR scaling. A GraphQL gateway would need query-depth limits, per-field authorisation and awkward idempotency headers for money mutations. |
| Tracing and logs | **OpenTelemetry** SDK in every service, Jaeger (OTLP), pino JSON logs with `trace_id`, Prometheus `/metrics` | Hand-rolled correlation ids only | One trace id runs HTTP call, outbox event, Kafka message and consumer; the admin dashboard reads traces from Jaeger. |
| Tokens | **ES256** access tokens signed by ledger, verified with its public key; separate secret for refresh tokens; short-lived service tokens for payments to ledger | Shared HS256 secret | A leak of one verifier cannot mint tokens; one key or secret per purpose. |

## Starter code: what stayed and what changed

| Starter piece | Status |
|---|---|
| Auth module (register/login/refresh) | flow and routes kept; HS256 with secret fallbacks replaced by ES256 + separate refresh secret ("Auth keys and service-to-service trust"); refresh rotation bug fixed (F4) |
| `WalletsController` routes and guards | routes kept, `Idempotency-Key` added; IDOR and validation holes fixed (F2) |
| Naive CRUD `wallets.balance` | replaced by event sourcing; the old table is kept as `wallets_legacy`, existing wallets migrated without loss ("Ledger: event sourcing") |
| `synchronize: true` | replaced by migrations |
| Payments controllers/DTOs skeleton | kept as the shell; business logic, saga, ledger client and compensation written; DTO changed (decimal-string amounts, email recipient) |
| Empty notifications service | written from scratch |
| Frontend login + wallet list | kept as the style reference; the starter's own auth route handlers and API helper removed in favour of the BFF |
| Starter tests and CI | the F3 test that could not fail was fixed; changes to existing tests are listed in "Changes to existing tests"; CI now runs per service (lint, typecheck, unit, build, integration, compose build) |

Breaking API changes are listed where they happen: "API changes (breaking)" in the ledger section, the payments
sections, and "Changes to starter code" in the frontend section.

## Consistency model

Strong inside one service (one database transaction), eventual between services. Why: services own their data and
there is no distributed transaction, so cross-service agreement is reached by a persisted saga plus idempotent
events, never by sharing a lock.

| Invariant | Guarantee | Where and how |
|---|---|---|
| Every money operation sums to zero per currency | **strong, synchronous** | checked in code before commit and by a deferred DB trigger at `COMMIT` (ledger) |
| Balance is a projection of the events | **strong in ledger** (projection written in the same transaction); **eventual** for copies elsewhere (feed, pushes) | rebuild from events equals the projection: `GET /admin/v1/reconciliation` and test-side checks |
| Available = posted − active holds, never below 0 | **strong** | account rows locked in id order inside the transaction, DB `CHECK`; 200-way race test |
| Money = integer minor units, one FX rounding rule | **by construction** | `bigint`, decimal strings in JSON, ledger's rounding rule mirrored by payments' quote |
| Same `Idempotency-Key`, one effect | **strong** | unique constraint + `INSERT … ON CONFLICT` + request hash, also for parallel duplicates (50-way tests) |
| Events leave and are consumed once in effect | **eventual, at-least-once delivery** | transactional outbox (ledger, payments); consumers dedupe by event id in the same transaction |
| A saga never stays non-terminal | **eventual**, with one accepted exception | persisted state before side effects, deadlines, bounded retries, breaker; see the gap about a long ledger outage |
| A user touches only their own wallets | **strong, per service** | ownership checked server-side in ledger, payments, notifications and the BFF |
| Split bill status | **strong in payments**, **eventual** in the feed | bill row locked and updated in the transfer's `COMPLETED` transaction |

## Saga strategy and compensation

**Orchestrated, not choreographed** (ADR 0004). payments-service is the coordinator and keeps the state of every
transfer; ledger stays a passive source of truth with a small internal API (resolve, hold, release, capture).
Reasons: money movement needs one place that owns the deadline, retries and the rule "unknown outcome is never a
failure"; compensation must be explicit and testable step by step; a choreography would spread that rule across
services and make "never stuck" hard to prove.

States: `CREATED → RISK_CHECKED → RESOLVED → HOLDING → HELD → CAPTURING → COMPLETED`, with `COMPENSATING → FAILED`
as the failure path. The state is written *before* each side effect.

| Step | Side effect | If it fails | Compensation |
|---|---|---|---|
| Risk check | none | rejected → `FAILED` | nothing to undo |
| Resolve recipient + FX quote | none (read-only ledger call; FX priced once) | unknown recipient → `FAILED` | nothing to undo |
| Hold | funds reserved in ledger (available drops) | insufficient funds → `FAILED`; unknown outcome → retried with the same key; deadline reached → hold released | release is idempotent (`transfer:<id>:release`) |
| Capture | **one ledger transaction**: debit sender, credit recipient (+FX) | definite refusal (e.g. recipient blocked) → release the hold, `FAILED`; unknown outcome → retried with the same key, **never released**; `HOLD_ALREADY_CAPTURED` → `COMPLETED` | release only after a definite refusal; money is never both released and captured |
| Notify | outbox event in the same transaction as the state change | cannot fail the saga; delivery retried by the relay | none needed |

Stuck-saga handling: per-transfer deadline, retries with exponential backoff and jitter, lease takeover of a
stale worker, a circuit breaker on payments → ledger (open breaker = `retry_pending`, request kept), and a
`saga_stuck` log when a transfer is older than `SAGA_MAX_AGE_SECONDS`. Split Bill needs no compensation of its own:
a failed share transfer leaves the share unpaid and payable again.

## Event schema versioning

Every event carries `eventId`, `type`, `schemaVersion`, `occurredAt` and ids for correlation. Stored events are
never rewritten. In ledger, readers pass raw rows through a chain of pure upcasters (`vN → vN+1`,
`src/ledger/domain/upcasters.ts`); all types are still at v1, so the registry is empty and the mechanism is covered
by unit tests with a synthetic registry. An event of an unknown type or a newer version is refused on the write
path and shown raw with an `upcastError` in the admin event log. Kafka envelopes carry `schemaVersion` and
consumers validate strictly: an unknown version goes to the dead-letter topic (`<topic>.dlq`). Deploy rule:
upgrade consumers before a producer bumps a version.

## Indexes

| Purpose | Index / constraint |
|---|---|
| Optimistic concurrency, replay | `uq_events_stream_version (stream_id, stream_version)`; postings by account/position and by entry |
| Idempotency | ledger `processed_commands (scope, idempotency_key)` PK; payments `uq_transfers_owner_key`, `uq_split_bills_initiator_key` |
| Duplicate-effect guards | `uq_account_owner_currency`, `uq_split_shares_participant`, partial unique `uq_transfers_live_share` |
| Saga worker, polling | `ix_transfers_due`, `ix_transfers_owner_created`, `ix_transfer_steps_transfer` |
| Outbox relay and retention | `ix_outbox_unpublished`, `ix_outbox_published`, `ix_processed_commands_created` |
| Holds | `ix_holds_account_active`, `ix_holds_expiry_active` (expiry job) |
| Event dedupe, feed | `processed_events` PK `event_id`, `uq_activity_event_user`, `ix_activity_user_id`, `ix_activity_user_type_id` |
| Reminders | `ix_split_shares_reminder_due` |

## Tests

```bash
scripts/check.sh                       # what CI runs: typecheck, lint:check, unit tests, per app
scripts/check.sh ledger-service        # one app
docker compose up -d ledger-db payments-db notifications-db kafka redis
cd apps/<service> && npm run test:int  # integration tests against real Postgres/Kafka/Redis
```

| App | Unit | Integration |
|---|---|---|
| ledger-service | 231 | 188 |
| payments-service | 283 | 106 (includes e2e against the real ledger) |
| notifications-service | 141 | 26 |
| bff | 108 | 94 |
| frontend (vitest) | 77 | — |

(Counts after the review fixes below; the integration numbers were run against compose Postgres, Redis and
Kafka.) What they prove, mapped to spec §6: projection from events, zero-sum per operation and
compensation at every saga step (unit); transfer with FX, failure after hold with compensation, a lost capture
answer, a ledger crash between hold and capture, 12–50 parallel requests with one `Idempotency-Key`, 10 concurrent
transfers of 30 from 100 → exactly 3 succeed, a 300-operation random run followed by global reconciliation, and the
200-way hold race (integration, "Load / race test"). Starter findings F1–F4 each have a test that was committed red
first. Mutation checks (e.g. releasing after an unknown capture, a plain index instead of a partial unique one,
dropping an `@ApiHeader`) turn the matching tests red.

The browser flow (register, deposit, a push from outside without reload, transfer, feed, a bill created and a share
paid, admin page, reconnect badge, 23 checks in headless Chrome against the full compose stack) and the chaos runs
(ledger, payments-db and Kafka stopped and started) were run manually and are **not** part of CI.

## Found issues (starter code)

Each issue was reproduced by a test that was committed **red** first
(`b6d7939` for F1–F3, `fbb0de9` for F4), then fixed in the following commit. Line references point to the
starter commit `b48f595`.

Run the proofs:

```bash
docker compose up -d ledger-db
cd apps/ledger-service
npm test            # unit tests
npm run test:int    # integration tests: real Nest HTTP stack + Postgres (db `ledger_test`)
```

### F1. Concurrent withdrawals double-spend, concurrent deposits are lost

- **Category:** consistency under concurrent access
- **Where:** `apps/ledger-service/src/wallets/wallets.service.ts:38-52` (`deposit`, `withdraw`)
- **Problem:** both methods read the wallet, compute the new balance in Node and
  `save()` it as separate statements, with no transaction, lock or version
  check. Parallel requests all read the same old balance and overwrite each
  other: withdrawals pass the `balance >= amount` check against a stale value
  (double spend), and deposits overwrite each other (lost update).
- **How found:** code review (read-modify-write without a lock), confirmed with
  a concurrent integration test against real Postgres.
- **Reproduced by:** `test/integration/wallets-concurrency.int-spec.ts`
  - *never lets parallel withdrawals spend more than the balance* — before the
    fix: balance 100, 10 parallel withdrawals of 20 → **all 10 succeeded**
    (200 paid out of 100).
  - *applies every one of many parallel deposits* — before the fix: 10 parallel
    deposits of 10 → balance **20 instead of 100**.
- **Fix:** read → check → write now runs in one DB transaction that loads the
  wallet with `SELECT … FOR UPDATE` (`pessimistic_write`), so operations on the
  same wallet are serialised by Postgres (`WalletsService.changeBalance`).
  Waiting for the lock is bounded (`SET LOCAL lock_timeout = '5s'`), so a hot
  wallet cannot hold pool connections forever; on timeout nothing is changed
  and the API answers `409 Conflict` (safe to retry). This is an interim fix: the mutable `balance` column is replaced by an
  event-sourced projection in the ledger refactor, and these tests stay as
  regression tests.
  Also covered: *answers 409 instead of waiting forever when the wallet stays
  locked*.
- **Contract/behaviour change:** concurrent requests on one wallet now wait for
  each other instead of racing; new possible response `409` when a wallet stays
  locked for more than 5 s.

### F2. Any user can read, debit or credit any wallet (IDOR); wallet id not validated

- **Category:** authorization / input validation
- **Where:** `apps/ledger-service/src/wallets/wallets.controller.ts:35-48`,
  `apps/ledger-service/src/wallets/wallets.service.ts:30` (`getById`)
- **Problem:** `GET /wallets/:id`, `POST /wallets/:id/deposit` and
  `POST /wallets/:id/withdraw` only require *some* valid JWT. The wallet is
  loaded by id alone, so any authenticated user who knows (or obtains) a wallet
  id can see its balance and move its money. The id is not validated, so a
  non-UUID reaches Postgres and comes back as a 500.
- **How found:** code review (the controller ignores `req.user` on these
  routes), confirmed with a two-user integration test.
- **Reproduced by:** `test/integration/wallets-authorization.int-spec.ts` —
  before the fix another user got 200 on read, 201 on withdraw (owner's balance
  went from 100 to 41 after the attacker's withdraw and deposit), 201 on
  deposit; `not-a-uuid` ids returned 500.
- **Fix:** `ParseUUIDPipe` on `:id` (→ 400), and the service now loads wallets
  by `id` **and** `ownerId = req.user.userId`. A wallet that isn't yours is
  answered exactly like a missing one (404), so ids can't be probed. The
  ownership filter is part of the locked query from F1, so a foreign wallet is
  never read or locked. Extra regression tests: a foreign wallet's response is
  identical (status and body) to a random non-existent id's, and requests
  without a token get `401` on all three routes.
- **Contract/behaviour change:** foreign wallet → `404` (was `200`/`201`);
  malformed id → `400` (was `500`). Internal: `WalletsService.getById`,
  `deposit` and `withdraw` now take the caller's `userId`.

### F3. Unit test "does not allow withdrawing more than the current balance" could not fail

- **Category:** unreliable test
- **Where:** `apps/ledger-service/test/wallets.service.spec.ts:40-48`
- **Problem:** the test calls `service.withdraw(...)` without `await`/`return`
  and asserts inside `.catch()`. Jest finishes the test before the promise
  settles, so the assertion either runs after the test or never runs. It also
  only checked `toBeDefined()` on the error.
- **How found:** code review, confirmed by mutation: with the balance check
  removed from `withdraw`, the original test still passed.
- **Reproduced by:** the same test, rewritten to
  `await expect(...).rejects.toBeInstanceOf(BadRequestException)` and to assert
  that nothing was saved. Against the same mutation it now fails; against the
  real code it passes.
- **Fix:** the test above.
- **Contract/behaviour change:** none.

### F4. Old refresh tokens stay valid after rotation (bcrypt truncation)

- Category: security (authentication, token revocation).
- Where:
  - `apps/ledger-service/src/auth/auth.service.ts:80` stores
    `bcrypt.hash(refreshToken)`;
  - `:63` checks it with `bcrypt.compare` (starter `b48f595`).
- Problem:
  - bcrypt uses only the first 72 bytes of its input. For a refresh JWT that
    is the header and the first characters of the payload, which are the same
    for every token of a user.
  - So every refresh token the user ever got matches the stored hash.
    Rotation (refresh, new login) revokes nothing, and a stolen refresh token
    works until it expires (7 days).
  - Two parallel refreshes with one token both succeed.
- How found: security review of the auth key change. Confirmed by
  comparing two tokens of one user against one bcrypt hash.
- Reproduced by: `test/integration/auth-refresh.int-spec.ts` (all three
  tests red before the fix, commit `fbb0de9`):
  - *rejects a refresh token that was already rotated*;
  - *rejects the previous refresh token after a new login*;
  - *lets only one of two parallel refreshes with the same token succeed*.
- Fix:
  - The stored value is the SHA-256 of the whole token. A refresh token is
    a signed high-entropy value, not a password, so a slow hash adds nothing.
  - Rotation is one conditional `UPDATE … WHERE "id" = $1 AND
    "refreshTokenHash" = <hash of the presented token>`. A rotated token no
    longer matches, and of two parallel refreshes exactly one wins.
  - Refresh tokens also carry a unique `jti` since the auth key change.
- Contract/behaviour change:
  - A refresh token can be used once.
  - After a new login only the newest refresh token works.
  - Hashes stored before this change no longer match, so users log in again
    (already the case with the ES256 switch).
- Known limits (kept from the starter model, planned with the BFF session
  work):
  - one refresh token per user, so a login on a second device ends the first
    one's refresh;
  - logout: `POST /auth/logout` revokes the presented refresh token (idempotent, silent for invalid tokens; a stale
    token cannot kill a newer session);
  - no reuse detection. A rotated token that comes back only gets 401; it
    does not revoke the whole session (OAuth security BCP §4.14).

### Changes to existing tests

- `test/wallets.service.spec.ts`: F3 rewrite of the withdrawal test. Because
  of F1/F2 the repository mock gained a `manager.transaction` stub (delegating
  to the existing `findOne`/`save` mocks), and `deposit`/`withdraw` are called
  with a `userId`. The assertions of the existing deposit test are unchanged.
  Added: *locks the wallet row and filters by owner inside a transaction*
  (also asserts the `lock_timeout` is set).
- Unit tests (`npm test`) no longer pick up `test/integration/`. Integration
  tests have their own config and script (`npm run test:int`) and a separate CI
  job with a Postgres service.
- Ledger refactor (see "Ledger: event sourcing" below):
  - `test/wallets.service.spec.ts`: the TypeORM repository mocks are replaced
    by an in-memory `LedgerStore` that runs the real decision code
    (`UnitOfWork`, reducer, double-entry gate) and commits only on success.
    The three original behaviours are still asserted: deposit increases the
    balance (now also: the external account is debited), withdrawing more than
    the balance is rejected with nothing written (F3 stays awaited), and the
    wallet is locked together with its counterparty after an owner check.
  - Integration tests send amounts as strings (`{ amount: '20' }` instead of
    `{ amount: 20 }`), the API change below. The F1 "409 on a held lock" test
    locks the `account_balances` row instead of the removed `wallets` row.
    Assertions are unchanged.
  - The integration harness builds the schema from the real migrations
    instead of `synchronize`, and uses the same `ValidationPipe` options as
    `main.ts` (now with `forbidNonWhitelisted`).
  - Jest runs with `workerThreads: true`: with child processes a failing
    `bigint` assertion was reported as "Do not know how to serialize a BigInt"
    instead of a diff.
- Auth keys (ES256):
  - `test/auth.service.spec.ts`: the test module now provides the key material
    (`TOKEN_KEYS`) instead of setting `JWT_*_SECRET` env vars, because the
    service no longer reads secrets from `process.env` with fallbacks. The
    three tests and their assertions are unchanged.
  - The integration harness generates fresh ES256 keys per test file into a
    temp dir and passes their paths through env, as production does.
  - `test/support/` (shared test helpers) is excluded from unit test discovery.
  - `wallets-api` "correlation id" test: a non-UUID `X-Correlation-Id` used to
    be a 400; it is now replaced by a generated UUID (see API
    changes). The test asserts the new behaviour for several bad values.

- Payments outbox relay: `test/config/env.spec.ts` (`base` gained
  `KAFKA_BROKERS`) and `test/saga/saga-executor.spec.ts` / the integration
  harness `test/integration/helpers.ts` (env gained
  `OUTBOX_RELAY_INTERVAL_MS=0`), because the relay is on by default and then
  requires `KAFKA_BROKERS`. No assertion changed.
- Payments rate limit and retention: `test/config/env.spec.ts`
  (`base` gained `REDIS_HOST`; the "refuses to start without X" loop skips it,
  because Redis is only required while limits are on),
  `test/saga/saga-executor.spec.ts` (env gained `RATE_LIMIT_ENABLED=false`) and
  `test/integration/helpers.ts` (env gained `RATE_LIMIT_ENABLED`,
  `RETENTION_INTERVAL_MS=0`, Redis settings; new `rateLimit` / `redisPort`
  options). No assertion changed.
- Payments e2e: `test/integration/helpers.ts` gained an optional
  `keys` option (key material shared with a real ledger). Default behaviour
  and all assertions are unchanged.

### Noticed, not part of the planted issues (handled in later work)

- **Final live audit (click-through plus code review).** Found and fixed, each with a red test first:
  (1) **FX rounding minted money on a round trip.** Half-up on each leg turned 0.21 UAH into 1 cent and that cent
  into 0.41 UAH (+0.20 UAH per two transfers between a user's own wallets); both legs sum to zero, so reconciliation
  could not see it, and `assertNoArbitrage` only checked the rate product. `convertMinor` now floors in both services
  (ledger recomputes the credit with the same rule); test `fx-roundtrip.spec.ts` loops A->B->A for every default pair
  and amount 1..3000. **Behaviour change:** credits are never rounded up; amounts that floor to 0 are refused as before.
  Changed existing tests: both `money.spec.ts` (`1n USD->UAH at 0.5` now 0, the 1e23 boundary vector is `1e23 - 1`).
  (2) Parallel `POST /auth/register` of one email gave 500/502 (the loser hit the UNIQUE index); now 409
  (`auth.service.spec.ts`). (3) Registration password max is 72 **bytes** (bcrypt truncates after 72 bytes; `MaxBytes` counts UTF-8, so 40
  Cyrillic letters are refused) in ledger and BFF; login keeps 128 characters (now also enforced in ledger `LoginDto`, `login-dto.spec.ts`; before, only the BFF capped it). **Breaking API change:** register rejects
  passwords over 72 bytes. Deploy note for (1): a cross-currency transfer quoted before the rounding change and still
  in flight fails with `fx_mismatch` (terminal, hold released by compensation, nothing is debited without a credit). (4) Frontend: live
  activity capped at 200 and transfer statuses at 50 per tab (`messages-stores.spec.ts`). (5) Timestamps
  hydration-safe (`LocalTime`, `local-time.spec.tsx`).
  (6) **`/health` did not exist in ledger and payments** although this README (and the log/trace/Swagger exclusions)
  assumed it: the compose healthcheck is only a TCP probe, so a container stayed "healthy" with a dead database.
  Both services now serve `GET /health` (bounded `SELECT 1`, 200 `ok` or 503 `unavailable`, no driver error in the
  body; hidden from Swagger; `health.controller.spec.ts`). Compose still uses the TCP probe on purpose (a DB blip must
  not mark the app unhealthy during startup ordering); `/health` is for operators and orchestrators.
  Chaos results (live, 2026-12-17): ledger stopped mid 6 transfers -> all non-terminal, 7/7 `COMPLETED` after restart;
  payments-db stopped -> 502 while down, 5/5 `COMPLETED` after restart, balances exact; Kafka stopped -> money moves,
  feed catches up after restart (outbox); Redis stopped -> limits fail open (documented), WebSocket tickets fail closed.
  Left as is, on purpose: login limit is keyed by email (10/min), so someone who knows an email can make that account
  answer 429 for a minute; the alternative (per IP+email) lets a botnet guess passwords freely. A late `placeHold`
  after a FAILED transfer reserves funds until `HOLD_EXPIRES_SECONDS` (bounded, ADR 0004). Register reveals whether an
  email exists (409), which is the usual trade-off for a sign-up form; it is limited to 10/min per IP.
- **Hydration mismatch on timestamps (found by clicking through the running stack).** With a browser time
  zone different from the server's (UTC container), `/activity` threw React errors #425/#422 because five places
  called `toLocaleString('uk-UA')` with the default zone. New `components/LocalTime.tsx` renders UTC on the server
  and on the first client pass, then switches to local time after mount. Red test: `test/local-time.spec.tsx`.
  No existing test changed. Live checks that found nothing: money flows, parallel same-key transfers (one effect),
  IDOR on wallets/transfers/shares, refresh rotation and logout revocation, WebSocket ticket replay/garbage/flood,
  CORS, `X-Forwarded-For` rotation vs login limit, 2 MB body (413).
- **Full-project audit (final pass).** Fixed: (1) the default FX table had a
  risk-free cycle (`USD/EUR=0.92` x `EUR/USD=1.087` = 1.00004, a user could loop
  their own wallets and drain the FX accounts): `EUR/USD` is now `1.086` and
  `StaticRateProvider` refuses any table with a cycle of any length whose
  product exceeds 1 (exact rational check; tests in `fx-risk.spec.ts`);
  (2) logout did not revoke the refresh token: new `POST /auth/logout` in
  ledger, called by the BFF (tests: `auth-refresh.int-spec.ts`, `session.int-spec.ts`);
  (3) emails were case-sensitive (look-alike accounts): DTOs lower-case and trim,
  migration `LowercaseUserEmails` lower-cases existing rows (reworked in the
  review round below: it no longer fails on a case-only duplicate); (4) login skipped bcrypt for unknown
  emails (timing oracle): a dummy hash is always compared; (5) raw-token
  WebSocket login was meant to be off unless `WS_TOKEN_AUTH_ENABLED=true`, but
  the validated default was still `'true'` (really fixed in the review round below). Changed existing tests: `rate-limit.spec.ts` (AuthController now has
  a `logout` route), `realtime.server.spec.ts` and notifications
  `integration/helpers.ts` (enable raw-token login explicitly, they test that path).
  Not fixed, accepted: a `placeHold` whose answer is lost and commits in ledger
  later than the settle window described under "Limitations" leaves a hold until it
  expires (`HOLD_EXPIRES_SECONDS`, no money lost); `deposit`/`withdraw` keep the
  starter's optional `Idempotency-Key`; `npm audit` reports advisories in
  Next 14.2.35 (fix needs a major upgrade) and in transitive Nest 10 deps.

- **Review of the audit fixes (10 findings, all handled).**
  Each one has a test that was shown red first.
  1. *Raw-token WebSocket login was still on by default* (notifications): the
     validated env default was `'true'`, so an unset variable kept the legacy
     path. Default is now `'false'` (tickets only); with it `JWT_TICKET_PUBLIC_KEY_FILES`
     is required at startup. Tests: `env.validation.spec.ts`.
  2. *Split events were labelled `other` in the consumer metrics*: the four
     `Split*` types are in `KNOWN_TYPES`. Test: `event-processor.spec.ts`.
  3. *Every successful BFF logout was counted as an unusable upstream answer*
     (`bad_body`, the label reserved for "a money POST may have been applied"):
     ledger's logout answers `204` with no body. `UpstreamRequest.emptyBodyOk`
     marks calls where an empty 2xx is the success; the default is unchanged,
     so money POSTs keep the "outcome unknown" protection. The blanket
     `catch {}` is gone: a failed revocation (ledger down, breaker open, 429)
     is logged and counted in `bff_session_revocations_total{outcome="failed"}`;
     the cookies are still cleared either way.
  4. *Logout revocation silently stopped above 60 logouts a minute*: the route
     shared the per-address `refresh` limit and every BFF call comes from one
     address. Logout now has its own policy: 10 per minute per refresh token (a
     new `token` throttler keyed by a SHA-256 of the token, never the token) and
     a 3000/min per-address flood backstop. Security review follow-up: the BFF's
     own `/auth/logout` had no limit, so an anonymous flood could have used up
     ledger's shared per-address bucket; it now has 30/min per client address and
     skips the upstream call for a cookie that is not shaped like a JWT. The same shared-address weakness
     exists for `POST /auth/refresh`, `/auth/login` and `/auth/register` (30/min,
     60/min and 10/h for ALL users behind the BFF, so one client could lock the
     rest out); fixed in the audit round below.
  5. *Lower-casing migration*: it used SQL `lower()`, which differs from the
     JS `toLowerCase()` the DTOs use outside ASCII (e.g. `İ`), and it aborted
     on case-only duplicates, so ledger could not start. It now normalises with
     the same function as the DTOs (`auth/normalize-email.ts`, shared by all email DTOs) in
     id-ordered pages. If the normal form is already taken by another account
     the row is left unchanged, nothing is merged or deleted, and the user ids
     (not the addresses) are logged as a warning. **Residual risk:** a skipped
     account cannot log in any more (login normalises its input, so it reaches
     the other account, or none), and its wallet stays untouched but unreachable
     until an operator renames or merges the accounts by hand. Nothing is lost
     and nobody can register the skipped spelling's normal form while its owner
     exists, so there is no takeover path. Deployments with no case-only
     duplicates (the expected case) are unaffected. Test:
     `migration-lowercase-emails.int-spec.ts`.
  6. *Deadlock between paying a share and the saga's `COMPLETED` transaction*:
     the saga locks transfer row, then bill row, then share row; `pay()` locked
     the share and then waited (in `INSERT ... ON CONFLICT`) for the transfer
     row the saga had already updated. `pay()` now never waits for a transfer
     row while it holds the share lock: under the lock it reads the share's
     live transfer without locking (MVCC reads never block); a same-key retry
     returns that transfer, any other attempt is `409`; the INSERT only runs
     when no live transfer exists, and nobody else can create one while the
     share is locked. Test: `split-pay.int-spec.ts`, which holds the saga's
     transaction open between its two steps (before the fix: `deadlock detected`).
  7. *Initiator's bill page polled a transfer it does not own* (404 forever,
     row stuck on "Створено"): progress is only followed for the participant's
     own share; the initiator reloads the bill on a live `split.paid` /
     `split.settled` event for that bill (and after a reconnect).
  8. *Five hand-written outbox `INSERT`s* are one `writeOutbox` helper
     (`outbox/write-outbox.ts`); `EVENTS_TOPIC` moved there.
  9. *Three copies of the `traceparent` validation* are one `resolveTraceparent`.
  Changed existing tests: notifications `env.validation.spec.ts` (`base` gained
  `JWT_TICKET_PUBLIC_KEY_FILES`; the production test now sets
  `WS_TOKEN_AUTH_ENABLED=true` explicitly to prove the refusal); ledger
  `rate-limit.spec.ts` gained assertions for logout, nothing removed. API
  changes: none (logout still `204`; a repeated token is `429` after 10 a minute).

- **Audit round (2026-12-17), shared-address limits.** Red test first
  (`rate-limit.spec.ts`: `RATE_LIMITS.refresh.token` missing, TS2339; address
  limits asserted >= 1000). Fix: `register` 1000/h, `login` 3000/min and
  `refresh` 3000/min per address as backstops, `refresh` also 10/min per token
  hash. Changed existing tests: ledger unit "logout is limited per token" lost
  the `logout.ip > refresh.ip * 10` comparison; int `rate-limit.int-spec.ts`
  "login: spoofed X-Forwarded-For" now proves it through the per-email limit,
  "register: 10 per hour" and "refresh: limited too" were replaced by "users
  behind one address are not throttled together" and "refresh: one token 10/min".
  Checked and consistent (no change): browser talks to the BFF directly with
  `TRUST_PROXY_HOPS=0`; Server Component fetches use `cache: 'no-store'`; login
  is limited per IP and per email in the BFF; feed cursors are digits-only (<=18);
  no skipped tests; Split reminders and retention workers exist.

- `getOrCreateForUser` can create duplicate wallets for one user and currency
  under concurrency (no unique `(ownerId, currency)` constraint). **Fixed in
  the ledger refactor:** unique index + `INSERT … ON CONFLICT DO NOTHING`;
  test: 20 parallel `POST /wallets` give one wallet.
- Money is handled as JS `number` (`Number(balance)`, `toFixed(2)`). **Fixed in
  the ledger refactor:** integer minor units (`bigint`) end to end.
- `synchronize: true` and an open `enableCors()`. **Fixed:** migrations; CORS
  only for origins listed in `CORS_ORIGINS` (none by default: the frontend
  calls the API server-side).
- Hardcoded JWT secret fallbacks (`?? 'change-me-…'`) in the auth module.
  **Fixed with the auth key change:** keys and the refresh secret come from
  validated config only; the service refuses to start without them.
- `JwtStrategy.validate` does not reject a token without `sub`. **Fixed:**
  tokens without `sub` or `exp` are rejected (test: `auth-tokens.int-spec.ts`).

## Ledger: event sourcing (refactor of the starter's naive balance)

The starter stored a mutable `wallets.balance` column. The ledger now keeps an
append-only event log and derives balances from it (spec §3.3.1, §4.2).

**What stayed / what changed**

| Starter piece | Now |
|---|---|
| Auth module, users table | register/login/refresh flow unchanged |
| HS256 JWT with secret fallbacks | ES256 access tokens, separate refresh secret, no fallbacks (see "Auth keys") |
| `WalletsController` routes and guards | unchanged routes; `Idempotency-Key` header added |
| `WalletsService` read-modify-write of `balance` | decisions on the event-sourced account, one DB transaction per command |
| `wallets` table | migrated to event streams, then renamed `wallets_legacy` (kept for audit, never written) |
| `synchronize: true` | TypeORM migrations, applied before the app starts (advisory-locked) |

**Migration of existing wallets** (`1765929600001-backfill-legacy-wallets`):
every wallet keeps its id and becomes an account stream; a positive balance
becomes an opening-balance entry against `external:<CUR>`. The `wallets`
table is locked for the migration and renamed to `wallets_legacy`, not
dropped. Duplicate wallets of one owner and currency (possible through the
starter's creation race) are merged into the one with the smallest id: each
keeps its own opening entry (`legacyWalletId` in the event metadata), so no
money is lost; the other ids answer 404 afterwards. An unknown currency, a
negative balance or one above the account limit stops the migration with an
error, and nothing is changed.

**How a money command runs** (`src/ledger/infrastructure/ledger-store.ts`):
claim the idempotency key → lock the involved account rows in ascending id
order (no deadlocks; bounded wait → 409) → pure decision code checks the
rules (`src/ledger/domain`) → double-entry check (postings of every entry sum
to 0 per currency) → batched insert of events, postings, holds, outbox
messages and the balance projection → store the response for the key →
commit. Deposits and withdrawals are mock bank rails: each is a journal entry
between the wallet and the `external:<CUR>` system account.

**Guarantees enforced by the database as well, not only by code:** `events`
and `postings` reject `UPDATE`/`DELETE`/`TRUNCATE`; a deferred trigger rejects
at `COMMIT` any journal entry whose postings do not sum to zero; a `CHECK`
forbids negative available money on user accounts; `UNIQUE (stream_id,
stream_version)`; a posting can only be in its account's currency (composite
foreign key); one wallet per owner and currency.

**Known gaps (planned):** the app connects as the database owner (a
superuser in compose), which could disable triggers; a separate least-privilege
role for the app (no `UPDATE`/`DELETE`/`TRUNCATE` on `events`/`postings`) is
planned. Old idempotency keys and published outbox rows are cleaned up by the
retention job (see "Retention"), and rate limits are in place (see "Rate limits") (BFF / throttler). Deposit is a
self-service mock rail by design (spec §9).

**Load:** the system accounts that pair with every deposit/withdrawal are
split into 8 shards per currency (`external:USD:0..7`, picked by a hash of the
wallet id). With a single row, every deposit in the system would queue on its
lock. Writes to different wallets therefore don't contend; writes to one
wallet are serialised by design. Each command runs a constant number of
statements (batched `unnest` inserts), and streams are never replayed on the
request path: the `account_balances` row is the snapshot.

**API changes (breaking)**

- `POST /wallets/:id/deposit` and `/withdraw`: `amount` is a decimal string
  in major units (`"20.00"`), not a JSON number. Numbers, more decimals than
  the currency has (`"1.001"`), signs, exponents and unknown fields are
  rejected with 400. Reason: no floating point anywhere in money handling.
- Wallet responses keep `id`, `ownerId`, `currency` and `balance` (now a
  string, e.g. `"80.00"`) and add `available` and `held`.
- Optional `Idempotency-Key` header on deposit/withdraw: the same key with the
  same body returns the stored response (`Idempotent-Replayed: true`) without
  moving money again, also for parallel duplicates; the same key with a
  different body is 422. Keys are scoped per user. Business rejections (e.g.
  `INSUFFICIENT_FUNDS`) are stored and replayed too: the same key always gives
  the same result, even if the balance changed in between; a new attempt needs
  a new key. Malformed requests (400 from validation) are not stored.
- Optional `X-Correlation-Id` header: accepted only as a UUID; any other value
  (or none) is replaced by a generated UUID instead of failing the request,
  because the id is stored in event metadata and logs forever. The effective
  id is echoed in the `X-Correlation-Id` response header.
- Access tokens are now ES256 with `iss`/`aud`; tokens issued before this
  change are rejected (users log in again). Refresh tokens carry their own
  `aud` and a `jti`; old refresh tokens are rejected as well.
- Errors carry a stable `error` code (`INSUFFICIENT_FUNDS` stays a 400 as in
  the starter); a busy wallet is 409.

## Auth keys and service-to-service trust

**Problem.** The starter signed access tokens with one HS256 secret (with a
hardcoded fallback). Every service that verifies such a token could also mint
one for any user, so the secret would have to be copied to payments,
notifications and the BFF. The transfer saga also calls the ledger from
background workers, long after the user's 15-minute token may have expired.

**Decision.**

| Token | Signed by | Algorithm | Accepted where |
|---|---|---|---|
| Access | ledger | ES256 (P-256), `kid` header | public API of every service (`iss=ledger-service`, `aud=p2p-api`) |
| Refresh | ledger | HS256 with its own secret (generated file, `JWT_REFRESH_SECRET_FILE`) | only `POST /auth/refresh` (`aud=ledger-refresh`, unique `jti`) |
| Service | payments | ES256 with payments' own key | only ledger `/internal/v1/*` (`iss=payments-service`, `aud=ledger-internal`, `act.sub` = user, lifetime ≤ 300 s) |

- Other services verify access tokens with the **public key only**; nobody
  but ledger can mint them.
- Every verifier pins algorithm, issuer and audience, and requires `sub` and
  `exp`. That blocks `alg: none`, the HS256-signed-with-the-public-key
  confusion, and using one token kind as another. Each case has a test
  (`test/integration/auth-tokens.int-spec.ts`, `test/auth/*.spec.ts`).
- Why ES256: the JWT libraries already in the project support it (EdDSA is
  not supported by them). Tokens are short and signing is fast. RS256 would
  also work, at a larger size.
- Rotation: `kid` is the RFC 7638 key thumbprint, and verifiers accept a list
  of public keys (`JWT_ACCESS_PUBLIC_KEY_FILES`).
- Keys are files, not env vars, so they do not show up in `docker inspect`.
  - The one-shot `auth-keys-init` service creates missing keys in the
    `auth-keys` volume.
  - Each service mounts only its own private key directory plus the public
    keys (volume subpaths, read-only, Compose ≥ 2.30).
  - The refresh-token secret is generated the same way (48 random bytes) and
    read from a file. No secret value lives in `.env.example`, because
    compose runs with that file and a published example secret would let
    anyone sign refresh tokens.
  - Startup checks the curve and the key pair, refuses the same public key
    for access and service tokens, and fails fast without printing key
    material.
- Trade-off: payments can act for any user on the internal API. This is what
  the orchestrator needs. The limits (see also the FX check below):
  - service tokens are short-lived and bound to the ledger audience;
  - ledger still checks that `act.sub` owns the wallet or hold;
  - the BFF never routes `/internal`.
- With more time:
  - Vault/KMS-managed keys;
  - JWKS endpoints;
  - mTLS between services;
  - a `jti` replay cache;
  - refresh-token reuse detection.
- Rate limiting of login, refresh, register and logout is in place (ledger
  throttler and BFF, both Redis-backed; see "Rate limits").

## Internal ledger API (used by the transfer saga)

Service token required. Every money command requires an `Idempotency-Key`:
the saga retries on timeouts, and a retry must get the stored outcome, not a
second effect. Each command is one ledger transaction, with the same write
path as deposits/withdrawals.

| Route | What it does |
|---|---|
| `POST /internal/v1/accounts/resolve` | Finds the user's wallet in a currency by `userId` or `email`, creating it on first need. Unknown user → 404. |
| `POST /internal/v1/holds` | Reserves money on a wallet owned by `act.sub`. Available drops, the posted balance stays. Foreign wallet → 404, not enough money → 400. |
| `POST /internal/v1/holds/:id/release` | Compensation. Gives the money back. An already released or expired hold → 200 with its final status (a retry can never get stuck). The `reason` is not part of the idempotency hash, so a retry with the same key replays even if the reason differs. A captured hold → **409 `HOLD_ALREADY_CAPTURED`**: the saga must never believe money came back when it did not. |
| `POST /internal/v1/holds/:id/capture` | Settles the hold as a transfer in **one journal entry**: sender −a, recipient +a. Cross-currency: sender −a A, `fx:A` +a A, `fx:B` −b B, recipient +b B, so each currency sums to zero. A blocked recipient → 409, the hold stays active and the saga releases it. A released or expired hold → 409 `HOLD_NOT_ACTIVE`; a hold past its `expiresAt` → 409 `HOLD_EXPIRED`, even if the expiry job has not closed it yet. Both are terminal for the saga, which then releases. `HOLD_ALREADY_CAPTURED` on capture (a retry with a lost key) means the money **did** move: the saga marks the transfer completed and never compensates. |

- Ownership is checked by ledger under the account lock, for the user named
  in the service token. Payments cannot move another user's money by passing
  someone else's wallet id.
- **FX:** pricing lives in payments (spec bonus `fx-service` later), and
  ledger does not choose the rate.
  - It does check that the credited amount equals the held amount converted
    at the stated rate, with **one rounding rule: exact rational arithmetic
    in `bigint`, then DOWN (floor) to the target's minor unit, in the
    system's favour** (`convertMinor`; was half up, see "Final audit" below). A mismatch → 422 `FX_AMOUNT_MISMATCH`.
  - Without that check, a unit or rate bug in payments would mint money in
    the target currency that no zero-sum check can see (the `fx` account
    would just go negative).
  - The rate and quote id are stored in the event metadata for audit.
  - Remaining trust: a compromised payments could state a false rate. Only
    the FX service (or signed quotes) closes that.
- A parallel capture and release of one hold: exactly one wins, because both
  lock the sender's account. Money is conserved; this is tested over several
  rounds and followed by a reconciliation check.
- Holds have an expiry (30 s – 1 h). After it, capture is refused. A
  background job (`HoldExpiryWorker`, every `HOLD_EXPIRY_INTERVAL_MS`, default
  5 s, batches of `HOLD_EXPIRY_BATCH_SIZE`) closes overdue holds with a
  `HoldExpired` event, which gives the available money back if the saga died.
  Each hold is closed in its own ledger transaction that re-checks the hold
  under the account lock, so the job is safe next to capture/release and on
  several instances at once (the loser sees "already closed" and does
  nothing). A busy account is skipped and retried by the next run. Tests race
  the job against capture and release and check that exactly one wins, money
  is conserved and reconciliation stays clean.
- Two parallel holds with the same id on different wallets: one gets 201,
  the other 409 `HOLD_ALREADY_EXISTS` (the primary-key race is mapped, not a
  500).
- Inputs are validated even from a trusted caller: `null` and arrays in
  optional fields are rejected (400), and TypeORM is configured to throw on a
  `null`/`undefined` where-value instead of silently dropping the condition
  (that drop would turn "find this user" into "find any user").


## Admin: reconciliation

`GET /admin/v1/reconciliation[?from=<ISO 8601>&to=<ISO 8601>]`, admin role
only (401 without a token, 403 for a regular user; the role is read from the
signed access token, so a role change applies when the token is renewed).
Implemented in `ReconciliationService` (`src/ledger/reconciliation.service.ts`).

It answers two spec questions with one report:

1. **Global zero-sum for a period** (§4.2 Admin): per currency, credits,
   debits and net of all postings in `[from, to)` (half-open, so adjacent
   periods never double count; no period = all time). Net must be `0`. It also
   lists any journal entry whose postings of one currency do not sum to zero.
   The database already refuses such an entry at commit; this check proves it
   independently of that trigger.
2. **Rebuild from the event log** (§4.2 Ledger): every account stream is
   replayed with the same reducer the write path uses and compared with
   `account_balances` (posted, held, status, version, last position), the open
   `holds` rows and the sum of the account's postings. The rebuild always
   covers the whole history, whatever the period.

Design choices:
- **One snapshot.** Everything runs in one read-only `REPEATABLE READ`
  transaction, so the report is consistent while the ledger keeps taking
  writes: no false alarm from a half-applied command and no locks on the money
  path. A test runs the report repeatedly during parallel deposits.
- **Bounded memory.** Accounts are processed in chunks of 200 (keyset on
  account id) and each stream is folded event by event, in pages of 500 events
  per account and round trip, so the multi-million-event system shards cannot
  exhaust memory. Cost is O(events); a 5-minute timeout applies per statement
  (not per run), and the run holds one `REPEATABLE READ` snapshot for its whole
  duration, so run it as an admin or off-peak job. Only one run at a time across
  all instances (a Postgres advisory lock; a second request gets 409).
- **The report is the answer.** Inconsistent books are `200` with
  `consistent: false` and up to 100 readable mismatches (`truncated` says if
  there were more). A stream the reducer rejects is reported as a mismatch,
  not as a 500.
- Not done yet: a scheduled run (this is an on-demand call) and an alert.
  The test-side oracle `test/integration/reconcile.ts` stays independent of
  the production code on purpose.

Tests (`admin-reconciliation.int-spec.ts`): access control, consistent books
after deposits, a withdrawal, hold + capture and an open hold, a period that
excludes everything, invalid periods (400), snapshot consistency under
parallel writes (the test fails without `REPEATABLE READ`), and corruption
that must be detected and restored: an edited balance, a drifted status and
version, a hold row closed behind the ledger's back, and an unbalanced entry
inserted with the trigger bypassed.

## Admin: wallet event log

`GET /admin/v1/wallets/:id/events[?after=<streamVersion>&limit=<1..200>]`,
admin role only (same guard as reconciliation: 401 without a token, 403 for a
regular user, even for their own wallet). Implemented in `EventLogService`
(`apps/ledger-service/src/admin/event-log.service.ts`).

- Returns the wallet's event stream oldest first (spec §4.2 Admin): per
  event `eventId`, `streamVersion`, `globalPosition`, `type`,
  `storedSchemaVersion`, `occurredAt`, `payload` (shown in the current schema
  version after upcasting) and `metadata` (actor, on-behalf-of user,
  correlation id, idempotency key, FX quote). Amounts are minor-unit strings.
- **Keyset paging**: `after` is the last seen `streamVersion`, the answer's
  `nextAfter` is the cursor for the next page (`null` on the last one). No
  `OFFSET`, stable while new events are appended, served by the unique
  `(stream_id, stream_version)` index. Default page 50, at most 200.
- **An unreadable event does not break the log.** If an event cannot be
  upcast (unknown type or a newer schema version), it is returned with its
  raw payload and an `upcastError`, because an admin looking at a broken
  stream needs to see it, not get a 500.
- Unknown wallet: 404; malformed id or paging values, and unknown query
  parameters: 400. Any wallet may be read by an admin (system accounts too);
  this is the audit trail, so nothing is filtered out.

Tests (`admin-event-log.int-spec.ts`): access control, order and content of
a real history (open, deposit, withdraw, hold, capture), isolation between
wallets, paging without gaps or duplicates (including "limit equals what is
left" → no phantom next page; a mutation of that comparison fails it),
validation, and the unreadable-event case.

## Outbox relay: ledger events to Kafka

Implements the publishing half of ADR 0001 (transactional outbox). Code:
`apps/ledger-service/src/outbox/`.

- **What is published.** Every money command already inserts `BalanceChanged`
  rows into `outbox` in the same transaction as the events and the projection
  update. The relay (`OutboxRelayWorker`) is a background job that sends them
  to Kafka; writers never wait for the broker, and a Kafka outage never fails
  a transfer, deposit or hold. The service starts and accepts writes with
  Kafka down; rows just accumulate.
- **Wire format** (topic `ledger.events.v1`, key = account id): JSON envelope
  `{eventId, type, schemaVersion, aggregateId, occurredAt, payload}` plus Kafka
  headers `event-id`, `event-type`, `schema-version` and any stored header such
  as W3C `traceparent`. Amounts stay minor-unit strings. The mapping is a pure,
  unit-tested function (`outbox-envelope.ts`).
- **Delivery guarantee: at-least-once, in order per account.** One batch is one
  DB transaction: lock, read the oldest unpublished rows, send (awaited, idempotent
  producer, `acks=all`), set `published_at`, commit. Any failure rolls back, the
  same rows are sent again after a backoff. The only duplicate window is
  "broker acked, commit lost"; consumers dedupe by `eventId` (ADR 0001).
  A failing row is never skipped (skipping loses or reorders events).
- **One active relay.** The batch transaction takes
  `pg_try_advisory_xact_lock`; a second instance does nothing that tick. We did
  not use `SKIP LOCKED` because competing relays could publish a later update of
  an account before an earlier one. Per account, outbox ids are assigned under
  the account row lock, so id order equals commit order. Cross-account order is
  not promised. A crashed relay releases the lock with its connection.
- **Bounded waits.** The send runs inside the DB transaction, so connect and
  send are bounded by `OUTBOX_PUBLISH_TIMEOUT_MS` (default 5 s; a Node-level
  timeout backs up librdkafka's own, and the transaction has a 60 s
  `idle_in_transaction_session_timeout`). Failures back off exponentially (poll interval
  up to 30 s, 20% jitter). SIGTERM finishes the in-flight batch and flushes the
  producer (`enableShutdownHooks` was added to `main.ts` for this).
- **Config** (`.env.example`): `OUTBOX_RELAY_INTERVAL_MS` (0 = off),
  `OUTBOX_RELAY_BATCH_SIZE`, `OUTBOX_PUBLISH_TIMEOUT_MS`, `KAFKA_BROKERS`
  (required while the relay is on), `KAFKA_CLIENT_ID`.
- **Client.** `@confluentinc/kafka-javascript` as in ADR 0001; verified to load on
  `node:20-alpine` (the ADR's fallback condition did not trigger). It is
  `import()`ed lazily, so only the process that relays loads librdkafka. Its
  install script is approved in `allowScripts`.

Tests: unit (`test/outbox/`: envelope, backoff, worker orchestration with a fake
store, env validation) and integration. `outbox-relay.int-spec.ts` covers the SQL
with a fake broker (rollback and resend, id order across batches, a lower id that
commits later, second instance backs off, lock released after failure).
`outbox-kafka.int-spec.ts` uses the real broker from compose
(`docker compose up -d kafka`, `localhost:9094`, override with
`TEST_KAFKA_BROKERS`): real deposit to envelope, 120 messages of one key in order
and none twice, unreachable broker leaves rows and recovers, and the module
running on its timer inside Nest. CI starts compose Kafka for these. The Kafka
spec leaves a native client handle after the unreachable-broker case, so
`test/jest-integration.json` has `forceExit`.

Known limits: a row that can never be sent (missing topic, oversized message)
blocks the queue behind it by design (skipping would reorder or lose events);
the worker exposes `consecutiveFailures` and logs every failed run, but there is
no alert or parking table yet. The relay speaks PLAINTEXT only (ADR 0001 allows it
inside the compose network); SASL/TLS settings are needed before using another
broker.

Not done: an outbox-lag metric/alert (oldest unpublished age). Old published rows
are cleaned by the retention job below; consumers and their `processed_events`
dedupe are described under "Notifications service".

## Retention: idempotency keys and published outbox rows

A background job (`src/retention`, off the request path) keeps two tables from
growing forever. The spec sets no retention period, so these are our choices:

- **Idempotency keys** (`processed_commands`) are deleted after
  `IDEMPOTENCY_RETENTION_HOURS` (default 168 = 7 days, **floor 24 h** enforced
  at startup). Trade-off, stated plainly: once a key is purged, a retry with
  the same key executes again (new money movement). The window must outlive any
  client or saga retry horizon; the payments saga keeps its whole retry budget
  (timeouts + backoff, ADR 0004) well under 24 h; 7 days is then generous. A request that races with the purge of its
  own (expired) key gets **409** and can be retried, never a 500. The floor must also exceed the time after which
  a saga counts as stuck: a stuck saga whose keys were purged would see `HOLD_ALREADY_EXISTS` on a repeated
  place-hold (it then compensates; capture and release stay safe because the hold status decides the outcome).
- **Outbox** rows are deleted only when `published_at` is set and older than
  `OUTBOX_RETENTION_HOURS` (default 168). Unpublished rows are never deleted,
  however old, so a long Kafka outage loses nothing (the backlog is the thing
  to alert on, still a follow-up). The event store, postings and projections
  are never pruned (they are the record of truth and feed reconciliation).
- **Mechanics:** every `RETENTION_INTERVAL_MS` (default 1 h, 0 = off) each
  table is cleared in batches of `RETENTION_BATCH_SIZE` (default 1000, at most
  50 batches per run) with `DELETE ... WHERE ctid IN (SELECT ... FOR UPDATE
  SKIP LOCKED)`. Several instances can run it at once without double work or
  waiting; a crash loses nothing. New migration adds the partial index
  `ix_outbox_published`; idempotency keys already had `created_at` indexed.
- Tests: unit `test/retention` (batching, cutoffs, failure isolation, env
  floor), integration `retention.int-spec.ts` (cutoffs on real Postgres,
  unpublished rows kept, concurrent runs delete each row once, event tables
  untouched, key replays before the purge and executes again after it), plus a
  unit test for the 409 on a key purged mid-request.

## Rate limits (ledger-service)

Spec §4.3 asks for rate limiting on login and transfer creation. Transfers live in
payments (rate limit added with the payments retention work), so this section covers ledger's own endpoints. Reasoning in
ADR 0006. Counters are in Redis (shared by all instances) through
`@nestjs/throttler` with a small custom storage (one atomic Lua script).

| Route | Limit | Key |
|---|---|---|
| `POST /auth/register` | 1000 / hour (flood backstop; per-client 10/min lives in the BFF) | socket address |
| `POST /auth/login` | 3000 / minute (backstop) and 10 / 15 minutes | socket address; email (case-insensitive, hashed) |
| `POST /auth/refresh` | 10 / minute and 3000 / minute (backstop) | SHA-256 of the refresh token; socket address |
| `POST /wallets/:id/deposit`, `/withdraw` | 30 / minute each | authenticated user |

Over the limit: **429** with `Retry-After-<throttler>` (seconds) and `X-RateLimit-*`
headers; the client stays blocked for one window.

- **Forged `X-Forwarded-For` does not help:** the address is the socket address and
  `trust proxy` is off (tested). The BFF must do the same and apply the real
  per-client limit; behind it, all ledger calls share the BFF's address, so the
  address limits here are only a backstop.
- **Order:** on deposit/withdraw the limiter runs after JWT authentication, so a
  request with a bad token gets 401 and spends nobody's budget (tested).
- **Fail open:** if Redis is down, requests are served and a warning is logged (max
  one per 10 s). A missing limit is a smaller outage than no login.
- **Known trade-off:** the per-email limit lets someone lock a known email out of
  login for 15 minutes. Chosen over unlimited password guessing.
- IPv6 addresses are counted per /64 prefix (throttler default), so rotating
  addresses inside one subnet does not help. `RATE_LIMIT_ENABLED=false` is
  refused when `NODE_ENV=production` (the Docker image sets it).
- Not limited: `/internal/v1` (service tokens) and admin routes. **Gap:**
  `POST /wallets` (creating wallets) is not limited yet; it needs a per-user cap
  rather than a rate (follow-up).
- **Config** (`.env.example`): `RATE_LIMIT_ENABLED` (`true`/`false`, off only for
  tests), `REDIS_HOST`, `REDIS_PORT`. `REDIS_PASSWORD` is passed by compose from the
  root `.env`, not stored in `.env.example`. New dependencies: `@nestjs/throttler`,
  `ioredis` (no install scripts).
- **Tests:** unit `test/rate-limit` (trackers, every auth route declares a policy,
  storage fail-open, env), integration `rate-limit.int-spec.ts` (real Redis: 429 +
  Retry-After, case-insensitive email, 30 parallel logins let exactly 10 through,
  forged `X-Forwarded-For`, per-user deposit limit, junk token spends nothing, no
  email in keys) and `rate-limit-failopen.int-spec.ts` (Redis unreachable). All other
  integration specs run with the limits off (`createTestApp` default) because they
  register many users from one address. CI starts the compose Redis for them.


## Load / race test (ledger-service)

Spec §6 asks for concurrent operations on one wallet whose total exceeds the
balance only if they all succeed. Transfer creation lives in payments, so this
test races the ledger primitives the saga uses: **hold → capture** (the end-to-end race through payments, 10
concurrent transfers of 30 from 100, is in "Payments service: end-to-end tests").
`apps/ledger-service/test/integration/ledger-load.int-spec.ts`, real Postgres,
HTTP through the full Nest stack, one instance, DB pool of 20.

| Scenario | Asserted |
|---|---|
| 200 parallel holds of 10.00 on a 1000.00 wallet | at most 100 win; `held` equals winners × 10.00; `available` = balance − held ≥ 0; losers are 400 or 409, never 5xx |
| Capture every winning hold in parallel into one wallet | each hold captured exactly once (409 lock timeouts retried); sender and recipient balances match to the cent |
| 20 parallel captures of the same hold, distinct keys | exactly one 200; wallets 60.00 / 40.00 |
| 300 random ops (deposit, withdraw, hold+release, hold+capture) on 8 wallets | no 5xx, `available = balance − held ≥ 0` everywhere |

Every scenario ends with the test-side reconciliation (rebuild from events equals
the projection, SUM(postings) = 0 globally, per currency and per entry).

**Results** (laptop, Postgres 16 in Docker, app and DB on one machine, 3 runs;
informational, timings are printed as `[load]` lines and never asserted):

| Scenario | Wall time | Throughput | Latency p50 / p95 / p99 |
|---|---|---|---|
| 200 parallel holds, one wallet (100 won) | 0.84–0.98 s | 205–239 req/s | 0.59–0.67 / 0.80–0.93 / 0.82–0.96 s |
| 100 parallel captures, one recipient | 0.59–1.04 s | 96–169 req/s | 0.37–0.68 / 0.57–0.98 / 0.58–1.00 s |
| 20 parallel captures, one hold | 56–59 ms | ~350 req/s | 40 / 55 / 55 ms |
| 300 mixed ops, 8 wallets | 1.2–1.5 s | 197–249 req/s | 0.78–0.97 / 1.14–1.44 / 1.18–1.50 s |

Reading: requests on one wallet serialize on its row lock, so throughput per
wallet is roughly 100–250 commands/s here and latency under a 200-wide burst is
about the burst's drain time. That is the intended cost of the lock (invariant 3);
different wallets proceed in parallel. The spec gives no throughput target; no
tuning was done. Not covered by this test: multiple ledger instances, payments
in front, and sustained (minutes-long) load. Duplicate-key races are tested in
`wallets-idempotency.int-spec.ts`, capture vs release and vs expiry in
`internal-api.int-spec.ts`.

Run: `cd apps/ledger-service && npx jest --config test/jest-integration.json --runInBand test/integration/ledger-load`.

## Payments service: transfers API

This section covers creating and reading a transfer (the saga that executes it is described in
the following sections).

**API changes (breaking, starter contract)**

- `POST /transfers` and `GET /transfers/:id` now require a user access token
  (the starter endpoints were open). The owner always comes from the token,
  never from the body.
- `amount` is a decimal string in major units (`"20.00"`), not a JSON number,
  as in ledger. More decimals than the currency has, signs, exponents and
  unknown body fields are rejected with 400.
- `toWalletIdentifier` must be an email (the only identifier ledger resolves);
  it is trimmed; its case is kept because ledger matches the email exactly. New optional `toCurrency` (default: same as
  `currency`); the FX step itself comes with the saga.
- `Idempotency-Key` header is required (400 if missing or malformed).
  The response is `202` with `Location: /transfers/:id`.

**Idempotency.** Keys are scoped per owner: `UNIQUE (owner_id, idempotency_key)`.
Creation is one `INSERT … ON CONFLICT DO NOTHING RETURNING` in a READ COMMITTED
transaction together with the `TransferCreated` outbox row, so there is no
check-then-insert: parallel duplicates queue on the unique index, the losers
read the winner's committed row and answer `202` + `Idempotent-Replayed: true`
with the same transfer. The key is bound to the request by a hash of the
*parsed* request (minor units, trimmed recipient, defaulted `toCurrency`),
so `"10"` and `"10.00"` replay, while a different body under the same key is
`422`. Replays write no event. A replay returns the transfer's current state, not a
byte-identical copy of the first 202. Transfer rows are never purged, so a key never
expires (unlike ledger's, which are purged after 24 h+).

**Reading.** `GET /transfers/:id` queries by id *and* owner; someone else's
transfer and a missing one are the same `404` (no enumeration). The response
has `status` (`processing | retry_pending | compensating | completed | failed`,
derived), `state`, `failureReason`, amounts as strings and `steps[]` timings.

**Schema** (`payments-db`, migration `1766016000000-transfers`): `transfers`
(bigint minor units, CHECK constraints on amount, currency, state, failure
reason; partial index for due open transfers), `transfer_steps`, `outbox`
(same shape as ledger's).

**Tests.** Unit tests cover money vectors mirroring ledger's, request canonicalisation, DTO rules and the view;
integration tests (`cd apps/payments-service && npm run test:int`, needs `docker compose up -d payments-db`) cover
50 parallel duplicates, 422 on a changed body, per-owner keys, IDOR 404, 401 and DB-level CHECKs. No existing test
was changed.

**Known gaps:** `fromWalletId` ownership is not checked at creation (payments cannot see wallets): ledger rejects a
foreign wallet at the hold step through `act.sub`, shown as `FAILED` (`source_wallet_unavailable`; proven in the
end-to-end tests below). A transfer into the same account fails in the `RESOLVED` step before any hold is placed.
Whether an email is registered can be inferred from `recipient_unavailable`; the per-user rate limit narrows that.

## Payments service: saga execution

A background worker now drives every transfer to a terminal state
(`COMPLETED` / `FAILED`) by calling ledger's internal API. Pure decisions live
in `saga/saga-decisions.ts`; `saga/saga-executor.ts` runs one step and persists
the result.

**Rules that keep money safe**
- The state is written *before* the side effect (`HOLDING` before the hold
  request, `CAPTURING` before capture), so after a crash the row says what may
  already exist in ledger.
- An unknown outcome (timeout, network, 5xx, 401/403, 429, a 409 without a
  domain code = "busy") is never a failure. Capture is retried forever with the
  same key and body and is never followed by a release; ledger either replays
  the stored success or answers a final refusal once the hold has expired.
- `HOLD_ALREADY_CAPTURED` on capture *or* release means the money moved:
  `COMPLETED`. A capture refused with a definite code releases the hold first,
  then `FAILED`.
- Retries are byte-identical: hold id = transfer id, keys
  `transfer:<id>:hold|capture|release`, and the hold lifetime, quote and
  recipient account are read from stored columns (the hold lifetime is fixed
  at `RESOLVED → HOLDING`, migration `1766102400000-hold-expiry`).
- Claim: one statement with `FOR UPDATE SKIP LOCKED` and a lease; no HTTP call
  inside a DB transaction. Result: `UPDATE … WHERE version = $n`; a worker that
  lost the race drops its result. Transition + `transfer_steps` row + outbox
  event are one transaction.
- Circuit breaker (5 consecutive transport failures, 10 s open, one probe):
  while open nothing is sent, `attempts` does not grow, status is
  `retry_pending`. Domain rejections count as "ledger is alive".
- Risk (single-transfer cap, case-insensitive recipient blocklist) and FX
  (static table, ledger's rounding rule, 60 s quote, credit must be > 0 and fit
  a bigint) are config-driven. Daily limit is not implemented.

**Changed behaviour of existing code:** `publicStatus` reports `retry_pending`
whenever the next attempt is in the future (also with 0 attempts, i.e. breaker
open). The existing test was extended, not changed.

**What is missing / accepted gaps**
- Ledger unreachable longer than `SAGA_MAX_AGE_SECONDS` leaves the saga
  non-terminal: retries slow to 5 min and `saga_stuck` is logged. Nothing is
  guessed.
- If a hold request is still running in ledger when compensation asks to
  release it, release answers `HOLD_NOT_FOUND`. After a deadline give-up the
  saga keeps asking for a bounded window before it ends `FAILED` (see
  "Limitations"); a hold that commits even later stays until ledger's expiry job
  (default 15 min) releases it. Funds are locked, not lost.
- `RISK_MAX_TRANSFER_MINOR=0` means no cap (fail-open default); set it in
  production.
- (Superseded by the observability work: `traceparent` is stored on the transfer and saga events carry it.)
- Foreign `fromWalletId` ends `FAILED` (ledger rejects it through `act.sub`);
  proven in the cross-service e2e below, not with the fake ledger.

**Tests.** Unit: ledger client against a real local HTTP server, executor with a scripted ledger (one test per
compensation row), FX vectors mirroring ledger. Integration: real Postgres and a stateful idempotent fake ledger with
fault injection (connection dropped before/after applying, stalled answer, 500, busy 409): exactly one hold/capture
under lost answers, capture failing past the attempt budget, crash between effect and persist, stale-row race, 20
transfers over three parallel workers, lease takeover. Mutation checks: releasing after an unknown capture, or dropping
the `version` check, turn tests red.

**Found while testing:** `WORKER_ENABLED=false` was parsed as `true`
(class-transformer implicit conversion); `UPDATE … RETURNING` through TypeORM
returns `[rows, count]`.

## Payments service: outbox relay to Kafka

`apps/payments-service/src/outbox/` is the same relay as in ledger (see
"Outbox relay: ledger events to Kafka" for the full reasoning and ADR 0001,
amendment "relay in payments-service"). It is copied, not shared, because each
app is an independent package.

- **Events**: topic `payments.events.v1`, key = transfer id, types
  `TransferCreated`, `TransferStatusChanged`, `TransferCompleted`,
  `TransferFailed`. They were already written to `outbox` in the same
  transaction as every saga transition; the relay only sends them. Amounts are
  decimal strings; no e-mail or upstream body is on the bus.
- **Guarantees**: at-least-once, in id order per transfer (outbox rows of one
  transfer are inserted by transactions serialised through the `version`
  check), one active relay per database (`pg_try_advisory_xact_lock`), a failing
  row is never skipped. A Kafka outage does not slow or fail the saga.
- **Config**: `OUTBOX_RELAY_INTERVAL_MS` (0 = off), `OUTBOX_RELAY_BATCH_SIZE`,
  `OUTBOX_PUBLISH_TIMEOUT_MS`, `KAFKA_BROKERS` (required while the relay is on),
  `KAFKA_CLIENT_ID`; compose already waits for `kafka-init`.
- **Dependency**: `@confluentinc/kafka-javascript` (install script approved in
  `allowScripts`, as in ledger).

**Tests.** Unit: envelope, worker orchestration, env validation. Integration: `outbox-relay.int-spec.ts` (real
Postgres, fake broker: the seven events of a real saga in order with key = transfer id and no PII, rollback and
resend, order across batches, a lower id that commits later, second instance backs off, lock released after failure,
the saga completes while the relay never runs) and `outbox-kafka.int-spec.ts` (real compose Kafka: a real saga
reaches a consumer in order with headers, 120 messages of one key in order and none twice, unreachable broker
recovers, the module on its timer inside Nest). Mutation check: removing the advisory-lock guard turns the "one
active relay" test red.

**Not done**: an outbox-lag metric.

## Payments service: rate limit, retention, CI

**Rate limit on `POST /transfers`** (spec §4.3, ADR 0006 amendment). Same design
as ledger's (`@nestjs/throttler`, own Redis storage with one atomic Lua call,
fail open), copied because apps are independent packages, trimmed to one
throttler:

- **20 creates per minute per user** (verified token subject), 429 +
  `Retry-After-user` beyond that. The guard sits on the method, after the
  class-level `JwtAuthGuard`: a bad token is 401 and spends nobody's budget. It
  also bounds recipient-email probing (the "email enumeration" gap of the transfers API).
- A 429 happens before the handler: no `transfers` row, no outbox event
  (tested). A replay with the same `Idempotency-Key` **does** spend budget (the
  guard cannot know it is a replay); a client that gets 429 retries later with
  the **same** key, which stays safe.
- `GET /transfers/:id` is not limited (status polling; it only reads own rows,
  404 otherwise). No per-address limit: behind the BFF all calls share its
  address, so that limit belongs to the BFF.
- Redis keys are prefixed `rl:payments:` (ledger shares the Redis and its tests
  clear `rl:*`). Fail open when Redis is down, `RATE_LIMIT_ENABLED=false` is
  refused with `NODE_ENV=production` (the Dockerfile sets it).
- Config: `RATE_LIMIT_ENABLED`, `REDIS_HOST`, `REDIS_PORT`; `REDIS_PASSWORD` comes
  from compose (root `.env`). **Cleanup:** `.env.example` had a `REDIS_URL` with
  the dev password in it; nothing read it, so it is removed.

**Retention of published outbox rows.** `src/retention/` deletes rows with
`published_at` older than `OUTBOX_RETENTION_HOURS` (168) in batches
(`RETENTION_BATCH_SIZE`, at most 50 per run, `FOR UPDATE SKIP LOCKED`, every
`RETENTION_INTERVAL_MS`, 0 = off). Unpublished rows are never touched, so the
relay and the purge work on disjoint sets. Unlike ledger there is no
idempotency-key purge: payments keeps the key in `transfers`
(`owner_id, idempotency_key`), which is the record itself and is never deleted
(tested: a key still replays after a purge). New migration adds the partial
index `ix_outbox_published`.

**Compose and CI.** Compose passes `REDIS_PASSWORD` to payments-service (it
already waited for Redis and Kafka). New CI job `payments-integration`
(Postgres service `payments_test`, `docker compose up -d --wait kafka redis`,
`npm run test:int`), the twin of ledger's. `docker compose build
payments-service` was run locally and succeeds (librdkafka prebuild on alpine).

**Tests.** Unit: policy, guard order, storage fail-open, env rules, retention orchestration. Integration:
`rate-limit.int-spec.ts` (21st create is 429 and other users are unaffected, a 429 leaves zero rows, 40 parallel
creates give exactly 20 accepted, replay spends budget, bad tokens spend none, polling unlimited, only `rl:payments:`
keys), `rate-limit-failopen.int-spec.ts` (Redis on a dead port: 25 creates all 202) and `retention.int-spec.ts`
(cutoff, unpublished kept, batches, concurrent runs delete each row once, transfers untouched, index exists). Mutation
check: removing `@UseGuards(ThrottlerGuard)` turns the guard-order unit test and five integration tests red.

## Payments service: end-to-end tests with the real ledger

`test/integration/e2e-real-ledger.int-spec.ts` runs payments (real HTTP stack,
saga, worker, own Postgres) against the **real ledger-service**: its compiled
build is started as a child process by `test/integration/real-ledger.ts` on a
free port, with its own throwaway database `ledger_test` (compose ledger-db,
127.0.0.1:5433). Nothing in the money path is faked: users and wallets are
created through ledger's public API, tokens are issued by ledger and verified
by payments, service tokens are signed by payments and trusted by ledger (fresh
ES256 pairs per run, ADR 0005), and every assertion reads balances or the
admin reconciliation report **from ledger**. Reasoning and trade-offs:
ADR 0007 (fake ledger stays for fault injection, real ledger for contract).

| Scenario | What is asserted |
|---|---|
| Same-currency transfer | sender 100.00 → 70.00, recipient 30.00, no hold left, reconciliation consistent |
| USD → EUR (rate 0.92) | recipient's EUR wallet is created on first need and credited 27.60, status shows the credit |
| Someone else's `fromWalletId` | transfer ends `FAILED` / `source_wallet_unavailable`, victim's balance and available untouched, **no hold row** on the victim's account |
| Status of another user's transfer | 403/404 |
| Insufficient funds | `FAILED`, nothing reserved or moved |
| Deadline passes after the hold (compensation) | available drops to 40.00 while held, then the hold is `released` in ledger and available is back to 100.00 |
| Ledger killed (SIGKILL) between hold and capture | saga stays non-terminal, after restart it completes, exactly one debit (70.00), recipient 30.00 |
| Capture committed in ledger, answer lost | the saga replays the same key: `COMPLETED`, one debit (70.00), recipient 30.00 |
| 12 parallel POSTs, one `Idempotency-Key` | one `transfers` row, all 202 with the same id, one debit |
| 10 concurrent transfers of 30.00 from 100.00 | exactly 3 `COMPLETED`, 7 `FAILED`; sender 10.00, recipient 90.00, no overdraft; ~160-210 ms end to end on a laptop |

Every scenario ends with `GET /admin/v1/reconciliation` → `consistent`,
`zeroSum.ok` and `rebuild.ok` (global zero-sum and a rebuild of every balance
from the event log), except the pure status-visibility test.

**Findings while writing it (documented, no code change needed):**

- The saga deadline is enforced before the hold and at the confirm step; once
  in `CAPTURING` it is deliberately not (an unknown capture outcome is retried,
  never released). The first draft of the compensation test assumed otherwise
  and failed; ADR 0004 now says so explicitly.
- A foreign `fromWalletId` is accepted with 202 and fails inside the saga
  (ledger answers "not found", so existence of other users' wallets is not
  leaked). Not a synchronous 4xx by design: payments never reads ledger's data
  (ADR 0004 amendment).

**Running it.** `docker compose up -d payments-db ledger-db redis kafka`,
`npm ci` in both `apps/payments-service` and `apps/ledger-service`, then
`cd apps/payments-service && npm run test:int` (ledger is built on demand when
`dist` is older than `src`). Overrides: `TEST_LEDGER_DATABASE_{HOST,PORT,USER,
PASSWORD,NAME}`. CI job `payments-integration` got a second Postgres service
(5433) and an `npm ci` for ledger.

## Observability: traces, logs, metrics

Spec §2/§4.3: one trace id from the HTTP request through the saga and the
ledger into the Kafka event, JSON logs carrying it, and `/metrics`.

**Stack and why.** OpenTelemetry SDK (OTLP/HTTP) exporting to Jaeger
all-in-one (UI `http://localhost:16686`, in-memory storage), `pino` for logs,
`prom-client` for metrics. It is vendor-neutral, needs one extra container, and
Jaeger's query API is what the admin dashboard reads. No OTel
Collector yet (nothing to sample or fan out). The code lives in
`src/observability/` of ledger-service and payments-service (duplicated, like
all shared code here).

**How the trace survives the background worker.**
- Tracing is opt-in: it starts only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set
  (compose sets it), otherwise all OTel calls are no-ops, so tests need no
  collector.
- `POST /transfers` stores the request's `traceparent` in the new nullable
  column `transfers.traceparent` (migration `1766275200000`). A client-sent
  valid `traceparent` is honoured (it becomes the parent of the server span).
- Every saga step runs in a span `saga.<STATE>` parented on that stored value;
  the ledger call injects `traceparent`, so ledger's spans are in the same trace.
- Events carry it through Kafka in the outbox `headers` column (the relays
  already forwarded stored headers): payments writes the active step's context,
  ledger writes the context of the request that moved the money. Consumers
  (notifications step) extract it. kafkajs auto-instrumentation is deliberately
  not used: the relay publishes later, so the stored header is the right parent.
- Logs: JSON with `service`, `trace_id`, `span_id`, `correlation_id`;
  `Authorization` and cookies are redacted; request bodies and query strings are
  never logged. `/health` and `/metrics` are not logged or traced.
- Metrics at `GET /metrics`: process defaults, plus in payments
  `saga_step_duration_seconds{step,outcome}` and
  `transfers_finished_total{state}` (no user or wallet ids in labels).

**Checked by hand** (compose, one transfer of 10.00 with a client
`traceparent`): Jaeger shows one trace with payments `POST /transfers`, the
`saga.*` steps and ledger's `POST` spans; the three Kafka messages of the
transfer carry `traceparent` with the same trace id; the log line has the same
`trace_id` and `authorization: [redacted]`; `/metrics` shows one `COMPLETED`.

**Known limits.** `/metrics` shares the API port, so it is private only because
compose binds ports to `127.0.0.1` (do not route it through a public ingress).
Spans are not sampled and Jaeger loses them on restart. Transfers created
before the migration start a fresh trace per step. notifications-service continues the trace in its consumers (see below). No automated test
asserts a trace across two processes (checked manually above); automated tests
cover context storage, propagation into outbox headers, redaction and metrics.

**Dependencies.** `nestjs-pino@4` (v5 needs Nest 11), `@opentelemetry/*` 0.303
generation (the `api` peer must be `^1.10`); test-only: `sdk-trace`, `core`,
`context-async-hooks`.

**Changed existing tests.** `test/integration/transfers-api.int-spec.ts`
(*creates a transfer…*) gained one assertion that `transfers.traceparent` is
stored; nothing else was altered or weakened.

## Notifications service: consumers, feed, WebSocket

Spec §4.1/§4.2: `notifications-service` is subscribed to domain events, keeps
the user's activity feed and pushes real-time updates over WebSocket. It owns
its database (`notifications-db`) and never reads another service's data.

**Flow.**
`payments.events.v1` and `ledger.events.v1` (outbox -> Kafka) -> consumer ->
Postgres (feed) -> Redis pub/sub -> WebSocket `/ws`; the same feed over REST
`GET /activity`.

| Event | Stored in the feed | Pushed live |
|---|---|---|
| `TransferCreated` | owner: `transfer.created` | owner: `transfer.status` |
| `TransferStatusChanged` | no | owner: `transfer.status` (saga progress) |
| `TransferCompleted` | owner: `transfer.completed`, recipient: `transfer.received` (recipient's own currency) | owner: `transfer.status`, both: `activity` |
| `TransferFailed` | owner: `transfer.failed` (machine reason only) | same |
| `BalanceChanged` (ledger) | no | account owner: `balance.changed` (+ `streamVersion`) |

**Exactly-once effect on an at-least-once broker.** Offsets are committed by
hand after the database commit. In one transaction the event id is claimed
(`INSERT … ON CONFLICT DO NOTHING` into `processed_events`) and the feed rows
are written; a redelivered event finds its id and does nothing, also for
parallel duplicates (the unique key serialises them). A crash before COMMIT
leaves neither id nor rows, so the redelivery starts clean. Live-only events
store nothing and need no dedupe row.

**Failures.** Transient errors (database down, timeout) retry the *same*
message with capped backoff + jitter and never skip it (the partition waits,
so order is kept). Permanent errors (invalid JSON or payload, unsupported
`schemaVersion` of a known type) are copied to `<topic>.dlq` with reason
headers and then committed, so one poison message cannot block a partition; an
unavailable DLQ is retried too. Unknown event types are acked (producers may
add types). The event payload is validated as untrusted input (UUIDs,
decimal strings, currency codes, enum states) before use.

**Reconnect gets the real state.** Feed rows have a monotonic id used as a
cursor. After (re)connecting the client sends `{type:"resume", afterId}` and
receives the missed rows (`replay`, paged, `hasMore`); pushes arriving during
the replay are held and de-duplicated by id. Balances are not duplicated here
(they could drift from ledger): the client refetches them through the BFF and
drops `balance.changed` older than the `streamVersion` it already applied.

**Security.**
- WebSocket: the access token (ES256, same verifier as REST) goes in the first
  message, never in the URL; 5 s deadline; the socket is closed when the token
  expires; Origin allow-list; strict protocol (an unknown field closes the
  socket, so a user id cannot be smuggled in); 4 KiB text frames; message rate
  limit; per-user and unauthenticated-socket caps; ping/pong; slow consumers
  are dropped. The user id always comes from the token.
- REST feed: JWT guard, no user parameter at all (IDOR by construction),
  `type` whitelist, numeric cursors, page cap.
- Logs: `Authorization`/cookies/`Idempotency-Key` redacted, no payloads.

**Observability (ADR 0008).** `consume <topic>` span continues the producing
request's trace from the message `traceparent`; `live.publish` is its child.
Checked by hand on compose with a real transfer: one Jaeger trace contains
payments `POST` and `saga.*` spans, ledger `POST` spans and both
`consume payments.events.v1` / `consume ledger.events.v1` spans; Alice's socket
received `transfer.status` CREATED…COMPLETED, `activity` created/completed and
`balance.changed`; Bob's received `balance.changed` and `activity:
transfer.received`; both feeds had the right rows. Metrics:
`events_consumed_total{topic,type,outcome}`, `ws_connections`, `ws_push_total`.

**Tests.** Unit (envelope/payload validation, mapping table, retry/DLQ
policy, trace parenting, WebSocket protocol and limits on a real socket, token
verification incl. alg-confusion/forgery, controller validation, env). Integration
against real Kafka + Postgres + Redis: stored rows, owner + recipient rows,
same event delivered 9 times -> one effect, live-only events store nothing, poison
messages -> DLQ while the partition keeps flowing, unknown types ignored, a
transient DB failure retried without loss, no reprocessing after restart, REST
ownership/filter/paging/validation, push across two instances through Redis, no
push to other users, resume replays exactly the missed rows, foreign-user resume
refused, retention. The retention test caught a real bug: TypeORM returns
`[rows, count]` for `DELETE … RETURNING`, so the batch loop never ended (fixed).

**Known limits / not done.**
- (Superseded by the BFF WebSocket ticket: the browser connects with a single-use BFF ticket, ADR 0011; the raw-token login is
  disabled in compose and refused in production.)
- No throttle on `GET /activity` in notifications itself (the BFF rate-limits it). Pending
  (not yet authenticated) sockets are capped globally and per IP
  (`WS_MAX_PENDING_SOCKETS`, `WS_MAX_PENDING_PER_IP`).
- Deploy order: consumers must be upgraded before a producer bumps an event
  `schemaVersion`; an unknown version goes to the DLQ (no replay tool yet).
- Hardening from review: after shutdown no later offset is committed over an
  aborted message; an unexpected consumer error rebuilds the consumer instead of
  stalling silently; `occurredAt` outside 2000-2100 and Postgres data exceptions
  (`22xxx`, `23514`) are permanent (DLQ, `db_rejected`) so they cannot retry
  forever; amounts accept up to 24 integer digits.
- A duplicate event is not re-pushed; a Redis outage loses cross-instance pushes
  until clients resume. Split-bill overdue reminders were added with Split Bill.
- Swagger: see "API docs (Swagger)" below (added later).

**Dependencies.** `ws` (WebSocket), `@confluentinc/kafka-javascript`, `ioredis`,
plus the same observability set as the other services. Test-only OTel packages
as in the observability section.

## BFF: session, CSRF, validation, resilient upstreams

`apps/bff` (NestJS, port 3004) is the single entry point for the browser (ADR 0002).
The reasoning below is the ADR in short; the frontend talks to the BFF only (see the Frontend section).

**Session.** Ledger issues the tokens; the BFF turns them into two httpOnly,
SameSite=Strict cookies (`bff_at` for the whole API, `bff_rt` only for `/auth`) and
never puts a token in a response body. The access token is verified locally (ES256, public key only,
pinned issuer/audience, `exp` required) and forwarded unchanged, so ledger, payments and
notifications authorise again; the BFF adds no user id and rejects client-sent ones (unknown body
fields are 400, `X-User-Id`-style headers are ignored). Cookies only: an `Authorization`
header from the browser is ignored.

**Routes.** `POST /auth/register|login|refresh|logout`, `GET /auth/session`,
`GET|POST /wallets`, `GET /wallets/:id`, `POST /wallets/:id/deposit|withdraw`,
`POST /transfers` and deposit/withdraw (Idempotency-Key required on all money POSTs: stricter than
ledger, where it is optional, so every money call can be retried safely), `GET /transfers/:id`, `GET /activity`,
`GET /overview` (wallets + latest activity in parallel; a failing section is listed in
`degraded`, the rest is returned), `/health`, `/metrics`, Swagger at `/docs`
(first Swagger in the repo; off by default in production).

**CSRF.** Cookies are SameSite=Strict; additionally every POST needs `X-Requested-With: bff` and, if an
`Origin` is present, it must be in `CORS_ORIGINS` (403 otherwise).

**Failures.** One upstream client per service: timeout, jittered retries only for calls that are safe to
repeat (GET, or POST with an `Idempotency-Key`), circuit breaker. A deposit without a key is sent once,
because after a timeout the outcome is unknown (so every money POST requires a key). A failed POST
answers "outcome unknown, retry with the same Idempotency-Key"; a client retry may show
`Idempotent-Replayed: true` even for its first request, which is not an error. 5xx/network errors become 502/504/503 without the
upstream body; 4xx keep their status with only `statusCode/error/message/code`.

**Rate limits** (Redis, per user and per IP, fail-open and counted in a metric): login 20/min per IP and
10/min per account (hashed email), register 10/min, refresh 30/min, transfers 20/min per user, money 30/min,
feed 120/min. This closes the "no throttle on GET /activity" gap of the notifications service.

**Tracing.** The BFF starts the trace; one Jaeger trace now runs BFF -> payments -> ledger (and
notifications for the feed). Checked manually through compose with a real transfer: register, deposit,
transfer 202, replay (`Idempotent-Replayed: true`), status COMPLETED, another user gets 404 for both the
transfer and the wallet, a POST without `X-Requested-With` is 403.

**Tests.** Unit (cookie parsing/flags, CSRF matrix, token forgery/alg=none/expiry, upstream client
retry/timeout/breaker rules, error sanitising, rate-limit keys, env). Integration against a real Redis
with fake upstreams (login/refresh/logout cookies, wrong credentials, per-account limit,
key passed through, lost answer retried with the same key, no retry without a key, IDOR attempts,
partial overview, correlation id handling).

**Known limits.** Logout clears the cookies and revokes the refresh token in ledger (best effort: if ledger is
down the cookies are still cleared and the token expires on its own); the per-account login limit also counts successful logins, so
an attacker can keep one account's logins throttled (accepted against password guessing); behind a reverse
proxy `TRUST_PROXY_HOPS` must be set or all clients share one IP bucket; Swagger is on in compose (loopback
only), off by default in production; limits are fixed windows and
fail open if Redis is down; Secure cookies on `http://localhost` need Chrome/Firefox; the WebSocket ticket arrived
with the BFF ticket work.

## BFF: WebSocket ticket, admin routes, Jaeger dashboard data

**WebSocket ticket (closes the earlier notifications deviation).** `POST /realtime/ticket` (session + CSRF header, 10/min per
user) returns `{ticket, expiresAt, url}`. The ticket is an ES256 JWT signed by the BFF with its **own** key
(`bff/ticket.key`, generated by `auth-keys-init`, mounted only into the BFF), `iss=bff`, `aud=notifications-ws`,
30 s lifetime, a random `jti`, and the session expiry; it never contains the access token. The client opens
`url` and sends `{"type":"auth","ticket":"..."}` as the first message. Notifications verifies with the public key,
then consumes the `jti` with Redis `SET NX EX`: a replayed ticket (also against another instance) is refused with
close code 4401, and if Redis is down the connection is refused (fails closed). The socket is closed when the
user's session would expire; after a refresh the client asks for a new ticket. The old
`{"type":"auth","token":...}` login is off unless `WS_TOKEN_AUTH_ENABLED=true` (default off; production refuses true);
the frontend uses tickets only.

**Admin routes** (session -> admin role -> 30/min per admin; 401 / 403 otherwise): `GET /admin/wallets/:id/events`
and `GET /admin/reconciliation` forward to ledger with the caller's token (ledger checks the role again; money
values stay strings). `GET /admin/traces?service&lookback&limit` returns trace summaries only (root, duration,
services, error flag; no tags, urls or logs) and `GET /admin/saga-timings` returns count / errors / avg / p50 /
p95 / max per saga step, computed from payments' `saga.<STATE>` spans. Query values come from allow-lists and
bounded integers, so nothing user-controlled reaches Jaeger; a Jaeger failure is 502/503/504 without its body.
The dashboard page itself is described in the Frontend section. To get an admin locally, update `users.role` in
ledger-db and log in again (there is deliberately no API for it).

**Bug found in the BFF session work and fixed here.** The rate-limit guard read its policy only from the handler, so
the class-level limit on `GET /activity` was silently not applied. It now reads handler then class; a unit test
and an integration test (121st request is 429) cover it.

**Checked through compose:** a ticket opens the socket, the same ticket on a second socket and a raw token are
closed with 4401, a real transfer pushes `activity:transfer.received` to the recipient's ticket socket, a normal
user gets 403 on admin routes, the admin gets traces (a BFF trace spans bff, ledger, payments and notifications),
saga timings for six steps, the reconciliation report and a wallet event log. Finding: payments' background worker
emits many small polling traces, so a plain "latest N traces of payments" query returned none of the saga spans;
the BFF therefore queries Jaeger once per saga operation and merges the traces.

**Changed existing tests / API.** `RealtimeServer` takes two more constructor arguments (ticket verifier and
single-use store), so its unit spec was updated; `parseClientMessage` accepts `ticket` or `token` (exactly one).
New env: notifications `WS_TOKEN_AUTH_ENABLED`, `JWT_TICKET_PUBLIC_KEY_FILES`; BFF `TICKET_PRIVATE_KEY_FILE`,
`TICKET_TTL_SECONDS`, `WS_PUBLIC_URL`, `JAEGER_QUERY_URL`.

**Known limits.** Redis is on the WebSocket connect path; Jaeger keeps traces in memory (lost on restart);
saga timings are sampled (at most 100 traces per step) and use nearest-rank percentiles; the saga step list in the
BFF is a copy of payments' states.

**Hardening from the review.** A second `auth` frame sent while the first is still being verified is a protocol
error (it could have registered the socket twice); the replay marker lives 90 s regardless of instance clock skew;
production refuses `WS_TOKEN_AUTH_ENABLED=true`, a cleartext `ws://` public URL (except localhost) and, as before,
a missing Redis; a 4xx from Jaeger is 502, not an empty list. An admin can still fire up to 30 saga-timing requests
a minute (7 Jaeger queries each): accepted, admin-only and against an in-memory store.

## Frontend: BFF session, live WebSocket, transfer form, feed, admin

**Server/Client boundary.** *Server Components* render the page shells and the first data: the wallet list, the
first feed page (streamed in `<Suspense>`), the admin sections (reconciliation, traces, saga timings, each in its own
`<Suspense>` with its own error box), and the role check on `/admin` (UX only; the BFF enforces the role). They fetch
the BFF over the internal URL and forward the request cookies. *Client Components* own everything with a live channel
or a user action: the `RealtimeProvider` (the only WebSocket), the wallet balances, the transfer form and its saga
progress, the feed list with filters and "load more", the admin event-log form, login/register. They call the BFF
from the browser with `credentials: 'include'` and the `X-Requested-With: bff` header. The transfer form is a
Client Component and not a Server Action on purpose: the `Idempotency-Key` has to survive a failed attempt.
**No Server Actions are used anywhere.** The assignment recommends them for non-realtime mutations; here every
mutation (login, register, wallet, deposit, split bill create and pay) is a call from the browser to the BFF, for two
reasons: the BFF owns the session cookies and the CSRF header (a Server Action would be an extra hop that has to
forward both and the `Set-Cookie` of a refresh), and the money-related ones (deposit, split bill, share payment) need
the same client-kept `Idempotency-Key` lifecycle as the transfer. Server Components are used for everything that is
read first.

**Session.** The browser never sees a token (`document.cookie` is empty, `localStorage` has no keys; checked in a
real headless Chrome). Without the access cookie a request goes to `/session/refresh`, which renews the session
through `POST /auth/refresh` or sends the user to `/login?next=...`; `next` is accepted only as a same-origin path.
A 401 from a Server Component takes the same route; client calls do one single-flight refresh plus one retry.

**Realtime and the reconnect indicator.** Flow: `POST /realtime/ticket` -> open the returned `url` -> first frame
`{type:'auth', ticket}` -> `ready` -> `resume` from the last feed id the UI has. Every reconnect asks for a NEW ticket
(tickets are single use). Backoff is exponential with full jitter capped at 30 s; a 4401 close gets one session
refresh and then ends in "session expired"; 4403/4429 (and a 429 on the ticket) wait at least 15 s; 4400 stops.
After every reconnect the wallets and the first feed page are refetched and an in-flight transfer is re-read, so the
screen is correct even if pushes were missed. A badge in the header shows *Наживо* / *Перепідключення за N с (спроба n)*
with "Спробувати зараз" / *Офлайн* / *Сесія завершилась* (`aria-live="polite"`). Balance pushes are applied per wallet
only when `streamVersion` is newer than the last applied one; minor-unit strings are converted with BigInt (no floats).

**Transfer form.** The idempotency key is created at the first submit and kept until a definite outcome (2xx or a
non-retryable 4xx). A network error, 502, 503 or 504 means "outcome unknown": the form says so and the retry button
reuses the same key, so the transfer cannot be created twice; if the user changes the amount or recipient a new key is
used. A synchronous in-flight guard stops double clicks. The saga stepper follows `transfer.status` pushes and falls
back to polling `GET /transfers/:id` (growing delay) while the socket is not online. Wallet creation is get-or-create
on the ledger and needs no key; a small deposit field per wallet (the mock bank rail) is there only so the demo is usable.

**Hardening.** CSP with a per-request nonce and `strict-dynamic` (middleware), `connect-src` limited to self, the BFF
and the WebSocket origin, `frame-ancestors 'none'`, plus `nosniff`, `X-Frame-Options`, `Referrer-Policy`,
`Permissions-Policy`. No `dangerouslySetInnerHTML`; payloads are shown as text only (a test feeds
`<img onerror>` and checks nothing is injected). Errors show only the BFF's own `message` or a generic line. The login
button stays disabled until hydration: found in the browser run that a submit before hydration is a native GET that
would put the password in the URL.

**Changes to starter code (breaking wiring, not API).** Removed `app/api/auth/login|register` route handlers and
`lib/api.ts` (the browser/SSR now talk to the BFF; the old `accessToken`/`refreshToken` cookies are gone). The starter
`/wallets` page moved into the `(app)` route group and was rewritten; `/login` and `/register` keep their routes and
Ukrainian texts but call the BFF. `docker-compose.yml`: the frontend now depends on `bff` and no longer on ledger and
payments; `.env.example` has `BFF_INTERNAL_URL`, `BFF_PUBLIC_URL`, `WS_PUBLIC_URL`, `JAEGER_UI_URL` instead of
`LEDGER_SERVICE_URL`, `PAYMENTS_SERVICE_URL`, `NEXT_PUBLIC_WS_URL`. `scripts/check.sh` and CI now run the frontend unit
tests (vitest; before, the frontend had none). No existing test was changed.

**Tests.** vitest (jsdom, fake socket/fetch/timers): money conversion (incl. values beyond 2^53), backoff
bounds, safe redirects, idempotency-key lifecycle, message whitelist, balance `streamVersion` ordering, feed dedupe,
the BFF client (CSRF header, one refresh for parallel 401s, no refresh loop), the reconnect state machine (new ticket per
reconnect, 4401/4400/4429 paths, offline/online, heartbeat, stale socket after stop), and component tests (double click
sends once, retry reuses the key, changed body gets a new key, failure vs unknown outcome, push-driven progress, polling
fallback, feed filter/load more/live append/XSS, badge states, login redirect safety). A mutation check (new key on every
submit) turns the retry test red. Run: `cd apps/frontend && npm test`.

**Checked in a real browser (headless Chrome via DevTools, compose stack).** Register/login through the BFF, badge "Наживо"
after the ticket handshake, a deposit made from outside appears on the open page without reload, a transfer from the form
reaches COMPLETED from pushes, the feed renders and filters, `docker compose stop notifications-service` turns the badge
amber ("Перепідключення за N с") and `start` brings it back to green with a new ticket, an admin (role set in ledger-db)
sees the reconciliation card, traces and the wallet event log. Findings from this run: the pre-hydration native submit
(fixed, see Hardening); with Jaeger stopped the two Jaeger-backed admin sections show the BFF's "temporarily unavailable"
box while the rest of the page still works (and the BFF breaker needs its cool-down after Jaeger returns); a 429 on the
ticket endpoint during repeated reconnects led to the 15 s minimum wait. Not covered: Safari (Secure cookies on http),
a Playwright suite in CI. (Split Bill UI: see its own section.)

## Split Bill: backend

Spec §4.2. Reasoning: ADR 0013 (a bill is bookkeeping over ordinary transfers). The UI is described in its own section.

**API (payments, behind the BFF with the same paths; session cookie + `X-Requested-With: bff`).**

| Method and path | Notes |
|---|---|
| `POST /split-bills` | `Idempotency-Key` required. Body `{currency, total?, title?, dueAt?, participants:[{email, amount?}]}`. Equal split when no participant has `amount` (then `total` is required); custom shares when all have it (`total` optional, must equal the sum). 201, replay 200 + `Idempotent-Replayed`, other body with the same key 422. |
| `GET /split-bills?role=&limit=&cursor=` | My bills (initiator and/or participant), keyset-paged, newest first. |
| `GET /split-bills/:id` | Initiator: all shares. Participant: the bill and only their own share. Others: 404. |
| `POST /split-bills/:id/shares/:shareId/pay` | `Idempotency-Key` required, body `{fromWalletId}`. Starts a normal transfer to the initiator (202 + `Location: /transfers/:id`); follow it with polling or the WebSocket. 409 if the share is paid or being paid. |

No existing API changed (breaking changes: none). Additive: `GET /activity` knows four new `type` values
(`split.requested|paid|settled|overdue`) and items carry `billId` (null for transfer items; `transferId` is null for
split items).

**Rules.** Amounts are integer minor units; shares always add up to the total. Rounding rule of the equal split:
`base = total / n`, the first `total % n` participants (in the order given) get +1 minor unit, e.g. 100.00 / 3 =
33.34 + 33.33 + 33.33. At most 20 participants; the initiator cannot be a participant; duplicate emails are refused;
one currency per bill, paid from a wallet in that currency. Participants are resolved in ledger when the bill is
created (unknown email: 422 for the whole bill; ledger down: 503, retry with the same key).

**Status.** `PENDING` (nothing paid) -> `PARTIALLY_PAID` -> `SETTLED`, computed in the same transaction in which the
saga writes the share's transfer as COMPLETED. Invariant (tested in SQL): a share is PAID if and only if exactly one
COMPLETED transfer of the same amount exists for it, and there is never more than one non-failed transfer per share
(partial unique index). A failed payment leaves the share unpaid and payable again.

**Overdue reminders.** Optional `dueAt`. A background worker emits `SplitShareOverdue` for each unpaid share at `dueAt`,
then every `SPLIT_REMINDER_INTERVAL_HOURS` (24), at most `SPLIT_REMINDER_MAX` (3) times; `SPLIT_REMINDERS_ENABLED`,
`SPLIT_REMINDER_POLL_MS`, `SPLIT_REMINDER_BATCH` are the other knobs (payments `.env.example`). Notifications stores a
feed item and pushes it live to the participant (the initiator is told once, on the first reminder).

**Event contracts** (`payments.events.v1`, schemaVersion 1, ids and amounts only): `SplitBillCreated {billId,
initiatorId, currency, total, dueAt, shares[{shareId,userId,amount}]}`, `SplitSharePaid {billId, shareId, initiatorId,
participantUserId, amount, currency}`, `SplitBillSettled {billId, initiatorId, total, currency}`, `SplitShareOverdue
{... , dueAt, reminderNumber}`.

**Changed existing code and tests.** `TransfersService.create` now delegates to `createInTx` (same behaviour);
`hashTransferRequest` takes an optional share id (plain transfers hash as before); `TransferRepository.apply` calls
the settlement hook for transfers that belong to a share; the access-token strategy keeps the verified `email` claim;
test helper `tokenFor` accepts an email. One existing test fixture changed: `realtime.server.spec.ts` (notifications)
gained `billId: null` in its feed item (new field, assertions unchanged).

**Tests.** Payments unit: share maths (property: shares sum to the total for every total and n), status
aggregation, canonical form and hash. Payments integration (real Postgres, fake ledger): create/replay/parallel
duplicates/422 mismatch/503 while ledger is down, visibility and 404s, keyset paging, paying (PENDING ->
PARTIALLY_PAID -> SETTLED with concurrent completions), six parallel payments of one share with different keys charge
once, replay after the share is paid, one key for two shares is 422, failed payment then retry, reminders (once per
interval, stop at MAX, skip paid and in-flight shares, three workers at once never duplicate). A mutation check
(plain index instead of the partial unique index) turns the parallel-payment test red. End to end with the REAL ledger
(`e2e-real-ledger`): a 90.01 bill split between two participants (45.01 + 45.00) settles, balances are 90.01 / 54.99 /
55.00 and the reconciliation report stays consistent. Notifications: mapper unit
tests (DLQ for bad payloads), consumer integration with Kafka (feed rows, dedupe). BFF integration: auth/CSRF,
validation before any call, key pass-through and retry with the same key, sanitized errors, rate limit.

**Review (once, on the finished diff).** Money-safety: no double-charge or PAID-without-transfer path, no deadlock in the
lock order (transfer, bill, share); one defect fixed: a retry of a create after `dueAt` had passed was refused (422)
instead of replayed, so the "dueAt must be in the future" check now runs only when no bill exists for the key (test:
*a retry after dueAt has passed still replays the stored bill*). Security: no authorization or injection defect; fixed an
impossible cursor date giving 500 (now 400) and the per-position "participant N" message (now one generic 422, to give
no precise email oracle). Accepted risk: bill creation still reveals whether an email is registered (10 bills a minute
per user, 20 participants each) and opens a ledger account in the bill currency for real users; reminder events carry
no correlation id.

**Not done / follow-ups.** Cancelling or expiring a bill; paying a share in another
currency; e-mail delivery of reminders. (Bill pages and Swagger are described in their own sections.)

## Split Bill: UI

Pages `/split` (my bills, role filter, cursor paging), `/split/new` and `/split/[id]` (ADR 0014). Creating a bill and
paying a share use the same client-side `Idempotency-Key` lifecycle as the transfer form: the key is kept after an
unknown outcome and replaced only when the request changes. The detail page renders only what the BFF returns (a
participant sees their own share) and offers payment for the participant's own unpaid share, in a wallet of the bill
currency; progress comes from the shared `useTransferProgress` hook (WebSocket + polling fallback) and the bill is
refetched when the transfer ends and after a reconnect. The activity feed knows `split.requested|paid|settled|overdue`
(items without a transfer id, with a link to the bill). No breaking API changes; existing tests only got `billId: null`
in their activity fixtures. Not done: cancel/expire, cross-currency, e-mail delivery.
Later exercised in headless Chrome against the compose stack (manual, not in CI; see "Tests").

## API docs (Swagger)

Every REST service serves OpenAPI at `/docs` (JSON at `/docs-json`) when `SWAGGER_ENABLED=true`:
ledger `:3001`, payments `:3002`, notifications `:3003`, BFF `:3004`. The default is `false` when
`NODE_ENV=production`; each `.env.example` sets `true`, so compose has it on (ports are bound to 127.0.0.1).
The UI has no auth of its own: keep it off wherever the port is reachable by others. Controllers and DTOs carry
explicit decorators (no CLI plugin): tags, bearer schemes (`user-token`; ledger also `service-token` for
`/internal/v1`, which the BFF never routes), the `Idempotency-Key` header on every money POST, and the status
codes the services really return (e.g. insufficient funds is 400 in ledger, a reused key with another body is 422).
`/metrics` and `/health` are hidden. The notifications WebSocket (`/ws`) cannot be modelled in OpenAPI; its
handshake is described in that document's info text. Each service has `test/integration/swagger.int-spec.ts`
(routes, schemes, required idempotency header, annotated DTOs; mutation: dropping an `@ApiHeader` turns it red).
No API behaviour changed. New dependency: `@nestjs/swagger` (same version as the BFF) in the three services.
Not verified: the live `/docs` page of a running container (the tests build the document from the real app).

## Limitations, gaps and what we would do with more time

Collected from the sections above, in rough order of importance. Nothing here is hidden behind a passing
test: each item is either untested or deliberately accepted.

**Money and saga**
- A ledger outage longer than `SAGA_MAX_AGE_SECONDS` leaves the saga non-terminal: retries slow to 5 minutes and
  `saga_stuck` is logged, but the transfer is neither failed nor completed (guessing could lose or duplicate money).
  This is the one exception to "a saga never stays non-terminal"; an operator alert and a manual-resolution path
  are missing.
- If a hold request is still running in ledger when compensation asks to release it, release answers
  `HOLD_NOT_FOUND`. After a deadline give-up the saga now keeps asking (not counted as an attempt) until
  `WORKER_LEASE_SECONDS` have passed since the LAST place-hold attempt finished (anchored on its `transfer_steps`
  audit row, so retries do not move it; no wait if no request was ever sent), so a slow place-hold that commits late
  is still released. Past that window a still-later commit would stay locked until ledger's expiry job (default 15
  minutes): locked, not lost. Trade-off: a hold that never existed delays `FAILED` by up to that window.
- The FX arbitrage check (`assertNoArbitrage`) now covers cycles of any length (exact bigint rationals); only
  USD/EUR/UAH are supported today, so longer cycles cannot occur until more currencies are added.
- The daily transfer limit is not implemented; the single-transfer cap defaults to off (`RISK_MAX_TRANSFER_MINOR=0`)
  and must be set in production. FX is a static rate table, not a rate service (the optional fx-service is not built).
- Ledger connects to Postgres as the database owner (a superuser in compose), which could disable the
  append-only triggers. A least-privilege role without `UPDATE`/`DELETE` on `events`/`postings` is planned, not done.
- Reconciliation runs on demand (`GET /admin/v1/reconciliation`); there is no schedule and no alert. It replays
  streams in pages (500 events per account and round trip, so the multi-million-event system shards cannot
  exhaust memory) and one run at a time across instances (Postgres advisory lock, 409 otherwise). The run holds one REPEATABLE READ snapshot for its whole
  duration (the 300 s statement timeout is per statement), so keep it an admin or off-peak job. A stream
  without a projection row cannot exist (`events.stream_id` is a foreign key to `account_balances`).
- The payments circuit breaker ignores results of requests sent before it last changed state (epoch), so a slow
  old request can neither close it without a probe nor extend the open period.
- `npm audit --omit=dev` reports high/critical advisories in every app (e.g. `next` 14, `@nestjs/platform-express`,
  `@nestjs/swagger`, `@nestjs/config` via `body-parser`/`multer`/`lodash`/`js-yaml`, `tar` via bcrypt's installer).
  None of the affected code paths is reachable as used (no uploads, no `_.template` on input), but fixing them
  needs major upgrades (`next` 16, `@nestjs/*` 12) per app and is not done.
- A capture rejected with `ACCOUNT_BLOCKED` is always shown as `recipient_unavailable`, even if the sender is the
  blocked one (funds are released correctly, only the reason text is imprecise).
- Deposit and withdraw are self-service mock bank rails by design (spec §9).

**Security hardening (accepted, from the final review)**
- Compose ships dev passwords as defaults (`ledger`, `payments`, `dev-redis-password`); they are bound to
  127.0.0.1 only. Any real deployment must override them. Swagger is on only with `SWAGGER_ENABLED=true`: keep it
  off outside dev.
- Ledger's throttler fails open when Redis is down (`failOpenCount` counts it): login brute force is then bounded
  only by bcrypt cost. Alert on that counter.
- The per-email login limit (10 per 15 min, ADR 0006) lets an attacker lock a victim out for 15 minutes; the BFF
  per-IP limit makes it slow.
- A demoted admin keeps access until the access token expires (15 min); there is no access-token revocation list.
- If ledger is unreachable on logout, cookies are cleared but the refresh token stays valid until expiry
  (logged, metric `bff_session_revocations_total`).

**Split Bill**
- Same-currency shares only; no cancel or expiry of a bill; no e-mail delivery of reminders (feed and WebSocket only).
- Creating a bill reveals whether an email is registered and opens a ledger account for it (rate limited,
  accepted risk). Reminder events carry no correlation id.

**Messaging and observability**
- Delivery is at-least-once with dedupe; there is no DLQ replay tool, no consumer-lag or outbox-lag metric, and the
  deploy order "consumers before producers" for `schemaVersion` bumps is a manual rule.
- Jaeger keeps traces in memory only. The admin dashboard samples at most 100 traces per step.
- Rate limits are fixed windows and fail open when Redis is down (availability over strictness, tested).
- Ledger's upcaster registry is empty (all event types are v1); the mechanism is only unit-tested.

**BFF, frontend, API docs**
- The per-account login limit also counts
  successful logins; the breaker's 503 carries no `Retry-After`. The legacy raw-token WebSocket login still exists in
  notifications behind `WS_TOKEN_AUTH_ENABLED` (off by default, refused in production), unused by the UI.
- Ledger's per-address limits on register/login/refresh are now high flood backstops (BFF traffic shares one
  address); per-client limits live in the BFF, per-account/per-token limits in ledger. A client calling ledger
  directly is therefore limited per email/token, not per address, so ledger must stay private (compose binds it to
  127.0.0.1). Accounts whose emails differed only by case
  before the lower-casing migration keep their old spelling and need a manual merge (the migration logs their ids).
- Safari rejects `Secure` cookies on `http://localhost`. Production needs https/wss.
- No Playwright suite in CI; the headless-Chrome run of the Split Bill flow is manual and not in the repository.
  Not clicked through in the UI: paying the last share to `SETTLED`, custom-amount mode, the unknown-outcome retry
  (unit-tested only).
- Swagger UI has no authentication (off by default in production). No GraphQL schema; the spec allows Swagger.
- The load test targets the ledger primitives and a 10-way transfer race on one instance; there is no multi-instance
  or sustained load run, and no k8s/Helm (optional in the spec).

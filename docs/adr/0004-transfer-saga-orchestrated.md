# 0004. Transfer saga: orchestrated by payments-service

- Status: accepted
- Date: 2026-12-15
- Spec: §4.1, §4.2 Transfers / Split Bill, §4.3, §5, §6

## Context

A transfer spans payments (limits, fraud rules, FX quote, saga state) and
ledger (holds, postings). These are two services with their own databases and
no distributed transaction (§4.3). The requirements: compensation for every
step, no "stuck" sagas (timeouts, bounded retries), status polling plus a
realtime status, idempotent creation that survives concurrent duplicates, and a
circuit breaker on payments → ledger calls.

## Options considered

- **Choreography**: each service reacts to the other's events. No central
  state, so "where is transfer X and why is it stuck" needs correlating several
  logs. Timeouts and compensation logic get spread across services. Step order
  matters a lot here (money must be held before anything else), and implicit
  ordering through events is fragile.
- **Orchestration**: one coordinator owns an explicit state machine, calls the
  participants and decides on compensation.

## Decision

Orchestration in **payments-service**: it owns the transfer lifecycle, the
spec puts the saga there, and the status endpoint reads the coordinator's own
table.

### State machine

```
CREATED → RISK_CHECKED → [QUOTED] → FUNDS_HELD → CONFIRMED → COMPLETED
                 \            \           \            \
                  \            \           \            → (capture rejected) ┐
                   → FAILED     → FAILED    → COMPENSATING (release hold) → FAILED
any non-terminal step + ledger unavailable → RETRY_PENDING (same step, later)
```

| Step | Participant call (idempotency key) | On failure | Compensation |
|---|---|---|---|
| Risk check | local rules: per-transfer max, daily limit, blocklist | `FAILED` | none, nothing done yet |
| FX quote (cross-currency) | FX rate, quote TTL | `FAILED` | none |
| Hold | `POST ledger /holds` (`transfer:<id>:hold`) | insufficient funds → `FAILED` | none, the hold never existed |
| Confirm | recipient account active, quote still valid, limits re-checked | `COMPENSATING` | release hold |
| Capture | `POST ledger /holds/:id/capture` (`transfer:<id>:capture`): debit and credit in **one ledger transaction** | rejected (recipient blocked) → `COMPENSATING` | release hold |
| Notify | publish `TransferCompleted` (outbox) | retried by the relay | none: the money already settled correctly |

Key rules:

- **Debit and credit are a single local ledger transaction** (capture), so the
  "debited but not credited" state cannot exist. There is nothing to compensate
  after capture. Refunds are new reverse transfers.
- **An unknown outcome is not a failure.** After a capture timeout the saga
  retries the same idempotent command (the ledger returns the stored result).
  It never releases a hold whose capture might have succeeded.
- **`HOLD_NOT_ACTIVE` on capture is terminal, not retryable** (added
  2026-12-16, from the domain review). A retry with the same idempotency key
  replays the stored success, so this error means someone else closed the hold
  (the expiry job won the account lock, or it was released). The money never
  left the sender, there is nothing to compensate, and the saga goes to
  `Failed` (reason `hold_expired`). ~~Capture after `expiresAt` is allowed as
  long as the hold is still open.~~ **Amended 2026-12-16 (money
  review):** capture after `expiresAt` is refused with `HOLD_EXPIRED` (also
  terminal, the saga releases the hold), even before the expiry job closed
  it. Otherwise a late retry of an abandoned saga could move money after the
  user was told the transfer failed.
- **`HOLD_ALREADY_CAPTURED` on capture means Completed** (added 2026-12-16):
  it only happens when a capture is retried under a new key after the first
  one committed. The money moved, the saga must never compensate.
- **Cross-currency capture**: ledger checks `credit = convertMinor(held,
  rate)` (exact bigint, floor to the minor unit) and answers 422
  `FX_AMOUNT_MISMATCH` otherwise. Payments must price with the same rule.
- The ledger keeps the open holds in the account stream state, so a hold can
  be captured, released or expired **at most once**, even on replay.
- Every compensation is idempotent (`transfer:<id>:release`), and so are
  release after expiry and a double release.
- Safety net: a ledger hold expires on its own (e.g. 15 min), which is longer
  than the saga deadline (e.g. 2 min). A dead orchestrator therefore cannot
  freeze money forever.

### Persistence and execution

- `transfers`: id, owner, `UNIQUE (owner_id, idempotency_key)`, request hash,
  state, current step, attempts, `next_attempt_at`, `deadline_at`, version,
  failure reason, amounts and quote. `transfer_steps`: step, started_at,
  finished_at and outcome, which give per-step durations for the admin view.
- Each state transition and its outbox event commit in one transaction,
  **before** the side effect of the next step.
- Workers pick due sagas with
  `SELECT … WHERE state NOT IN (terminal) AND next_attempt_at <= now()
  FOR UPDATE SKIP LOCKED LIMIT n`, so several instances are safe. Index on
  `(state, next_attempt_at)`. A freshly created transfer is also kicked
  in-process for low latency.
- Retries: exponential backoff with jitter, at most N attempts per step. A
  per-step timeout and an overall `deadline_at` are set. Once the deadline has
  passed before `FUNDS_HELD`, the saga goes to `FAILED`; after it, to
  `COMPENSATING`.
- **Amended 2026-12-16 (found while writing the e2e tests against
  the real ledger).** The deadline is enforced only where giving up is safe:
  before the hold (`FAILED`, `deadline_exceeded`, nothing to undo) and at the
  confirm step between `HELD` and `CAPTURING` (`COMPENSATING`, release the
  hold). **Once the saga is in `CAPTURING` the deadline no longer applies:**
  the capture is retried until it has a definite answer, because releasing a
  hold whose capture may have committed would be the worse failure. The
  bound there is the ledger hold expiry (longer than the deadline) plus the
  capture's own `HOLD_EXPIRED`/`HOLD_NOT_ACTIVE` answers. The state table
  and the sentence above ("after it, to `COMPENSATING`") must be read with
  this rule.
- **Amended 2026-12-16: foreign `fromWalletId`.** Payments does not
  check wallet ownership itself (ledger is the authority). Ledger answers
  `ACCOUNT_NOT_FOUND` for an account the acting user does not own (no
  existence leak), no hold is placed, and the saga ends `FAILED` with reason
  `source_wallet_unavailable`. The POST itself still answers 202: the
  ownership check is a saga outcome, not a synchronous validation. Proven
  against the real ledger (ADR 0007).
- **Amended 2026-12-18: late place-hold.** When the saga gives up on a
  `place_hold` whose answer it never saw (`deadline_exceeded` or `retries_exhausted`), the request may
  still commit in ledger after the compensating release already answered
  `HOLD_NOT_FOUND`, leaving a hold with no owning saga until the expiry job
  closes it. Release therefore keeps asking (not counted as an attempt) until
  `WORKER_LEASE_SECONDS` have passed since the last place-hold attempt finished,
  anchored on its `transfer_steps` audit row so retries cannot move it. The cost
  is a delayed `FAILED` for a hold that never existed.
- Circuit breaker on the ledger client. When it is open the step is not
  attempted: the saga moves to `RETRY_PENDING` with a `next_attempt_at`, so the
  request is neither lost nor blocking.
- **Amended 2026-12-18: two give-up reasons.** A step used to record
  `deadline_exceeded` also when it simply ran out of attempts
  (`SAGA_MAX_ATTEMPTS`) a few seconds after the transfer was created, which
  hid whether ledger was slow or unreachable. The attempt budget now ends with
  `retries_exhausted`; the deadline keeps `deadline_exceeded`. Both are handled
  identically (FAILED before the hold, release with the late-commit window when
  a place-hold answer was never seen). Migration `RetriesExhaustedReason`
  widens the `ck_transfers_reason` check; stored rows are not rewritten.

### API and idempotency

- `POST /transfers` requires `Idempotency-Key`.
  - The insert relies on `UNIQUE (owner_id, idempotency_key)`. With a parallel
    duplicate, the loser hits the unique violation and returns the existing
    transfer.
  - The same key with a different body returns `422`.
  - The response is `202` with the transfer and a `Location` header.
- `GET /transfers/:id` (owner only) returns the state and the steps. Realtime
  updates come through notifications-service (WS), fed by `payments.events.v1`.
- Rate limit on transfer creation (Redis), per ADR 0006.

### Trust between services

- Ledger stays the authority on ownership: every hold or capture carries the
  acting user (signed service token with `aud=ledger-internal` and the user in `act.sub`), and
  ledger verifies that this user owns the source account.
- Recipient lookup (email to account in the transfer currency, created on first
  need) goes through a ledger endpoint, because users live in ledger's auth
  context.

### Split bills

A split bill is an aggregate in payments, with shares per participant.
- Paying a share starts a normal transfer saga to the initiator, with reference
  `splitBillId`. `TransferCompleted` updates the share, and the bill status is
  derived: `Pending`, then `Partially Paid`, then `Settled`.
- A scheduler emits `SplitShareOverdue` (outbox → Kafka) for unpaid shares
  after the configured due time, and notifications turns that into reminders.

### Consistency model (summary)

| Invariant | Guarantee | Where |
|---|---|---|
| No overdraft, postings sum to 0, balance = Σ postings | strong (one DB transaction) | ledger |
| One transfer per idempotency key | strong (unique constraint) | payments |
| Transfer state vs ledger state | eventual: saga, retries, compensation, deadline | payments ↔ ledger |
| Activity feed, notifications, split-bill status from events | eventual (Kafka, idempotent consumers) | notifications, payments |

## Consequences

- + One place answers "what happened to transfer X". Stuck states can be
  detected with a single indexed query, and step timings come for free.
- + Compensation is small: only the hold release.
- − payments depends on ledger's availability for progress (mitigated by
  retries, circuit breaker and deadlines). The coordinator is more code than
  choreography.
- − Exactly-once is not assumed anywhere. Correctness rests on idempotency keys
  for every ledger command and on deduplicating consumers.

## Implementation notes (2026-12-18)

The built state machine differs in names, not in intent, from the sketch above:

| Sketch | Built (`transfer-state.ts`) |
|---|---|
| `CREATED → RISK_CHECKED` | same |
| `[QUOTED]` | `RESOLVED` (recipient account resolved and the FX quote priced in one step) |
| `FUNDS_HELD` | `HOLDING` (hold requested) → `HELD` (hold confirmed) |
| `CONFIRMED → COMPLETED` | `CAPTURING → COMPLETED` (the confirm check runs between `HELD` and `CAPTURING`) |
| `COMPENSATING`, `FAILED` | same |
| `RETRY_PENDING` | not a stored state: a derived public status (`retry_pending`) shown whenever the next attempt is in the future |

The risk check implements the per-transfer cap and the blocklist; the daily limit
is not implemented (see README "Limitations").

# 0013. Split Bill: a bill is bookkeeping over ordinary transfers

- Status: accepted
- Date: 2026-12-17
- Spec: §4.2 Split Bill (group bill, each participant pays their own share as a separate transfer, Pending -> Partially Paid -> Settled, configurable overdue reminders through notifications), §4.3 (idempotency, authorization, rate limits), §5

## Context
An initiator creates a bill with a total, participants and shares. Each participant pays their share to the
initiator. The bill status is an aggregate of the shares. Unpaid shares past a due date trigger a reminder
delivered by notifications-service as an event on the queue. Money must keep every invariant of the transfer path
(double entry, holds, idempotency, saga that never hangs); a bill must never be able to charge someone twice or
mark a share paid without money having moved.

## Options considered
1. **A second payment path for bills** (own hold/capture calls) — duplicates the saga and its failure handling.
2. **A bill as a saga over the member transfers** — heavy: a bill can legitimately stay open for days, which a
   saga with deadlines is the wrong tool for.
3. **A bill as bookkeeping over ordinary transfers** — a share payment IS a transfer (same saga, same ledger
   calls, same status/WebSocket flow); the bill only records what is owed and aggregates what completed.

## Decision
Option 3, inside payments-service (it owns transfers).

- **Tables.** `split_bills` (idempotent per `(initiator, key)`), `split_shares` (integer minor units, ordered by
  `position`), `transfers.split_share_id`.
- **One live payment per share, enforced by the database.** A partial unique index on
  `transfers(split_share_id) WHERE state <> 'FAILED'`. The share row is also locked `FOR UPDATE` while the transfer
  is inserted, so parallel payers queue instead of racing; a second payment with another key is 409. A FAILED
  transfer frees the share for a retry. The idempotency hash includes the share id, so one key cannot be replayed
  for another share of the same payer.
- **Settlement in the saga's own transaction.** When `TransferRepository.apply` writes COMPLETED for a transfer with
  a `split_share_id`, the share is marked PAID, the bill status recomputed and the outbox events written in the SAME
  transaction (`split-settlement.ts`). No event bus sits between "money moved" and "share paid", and the status
  cannot drift. The bill row is locked first so two shares completing together cannot both count "n-1 paid". The
  hook never throws for business reasons (a throw would roll back COMPLETED after the capture).
- **Shares are exact.** Equal split: base = total / n, the remainder goes as +1 minor unit to the first
  `total % n` participants in the given order. Custom shares must add up to the total. Same currency only: a share
  is paid from a wallet in the bill currency, so the initiator receives exactly the share (no FX rounding).
- **Participants resolved at creation** through ledger `accounts/resolve` (before the database transaction, never
  inside it). We get their user ids, which the reminders and "my bills" need. Cost: an unknown email is a 422
  (limited probing, bounded by a per-user rate limit of 10 bills a minute) and ledger opens an account in the
  bill currency for each participant.
- **Visibility.** The initiator sees every share; a participant sees the bill and only their own share. Anyone else
  gets the same 404 as for a missing bill.
- **Initiator email** comes from the verified access token (`email` claim), never from the request.
- **Reminders.** A polling worker (like the saga worker) claims unpaid shares past `dueAt` with `FOR UPDATE SKIP
  LOCKED`, bumps `reminders_sent` / `next_reminder_at` and writes `SplitShareOverdue` to the outbox in one
  transaction: no lost and no duplicate reminder across crashes and replicas. Policy in env:
  `SPLIT_REMINDER_INTERVAL_HOURS` (24), `SPLIT_REMINDER_MAX` (3), `SPLIT_REMINDERS_ENABLED`. A share with a live
  payment is skipped and reminded again if that payment fails. Notifications turns the event into a feed item and a
  live push for the participant (and once for the initiator). No e-mail/SMS: out of scope.
- **Events** (`payments.events.v1`, schemaVersion 1, ids and amounts only): `SplitBillCreated`, `SplitSharePaid`,
  `SplitBillSettled`, `SplitShareOverdue`. Notifications stores `split.requested|paid|settled|overdue`; its feed
  table gets a nullable `bill_id` and `transfer_id` becomes nullable (CHECK: exactly one of them).

## Consequences
- Existing transfer behaviour is unchanged: `TransfersService.create` now calls an extracted `createInTx`; plain
  transfers hash exactly as before.
- Not covered (follow-ups): cancelling or expiring a bill, paying a share in another currency, e-mail delivery of
  reminders, reminders by timers instead of polling (polling is simpler and survives restarts).
- Deploy: notifications first (it already acks unknown event types, so the order is safe either way); payments
  migration adds a nullable column and a partial index only.

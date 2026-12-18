# 0007. Cross-service tests: fake ledger for faults, real ledger process for e2e

- Status: accepted
- Date: 2026-12-16
- Spec: §6 (tests), §8; ADR 0004 (saga), ADR 0005 (service tokens)

## Context

The transfer saga is correct only if payments and ledger agree on things that
live in two packages: the internal API contract, idempotency semantics, error
codes, the FX rounding rule, who owns an account. Unit tests with a fake cannot
prove that agreement. The spec asks for integration/e2e tests with a real
database: a transfer including FX, failure after the hold → compensation,
parallel duplicates → one transfer, and a race that must not overdraw.

Constraints: each app is an independent npm package (no workspaces, no
cross-app imports, Docker builds break otherwise), so payments tests cannot
`import` ledger code.

## Options considered

- **Only a fake ledger (the first approach used).** Fast and the only way to inject
  faults at exact moments (answer lost after commit). But it proves nothing
  about the real contract: the fake can drift from ledger.
- **Import ledger's Nest module into payments tests.** Breaks package
  independence (and Docker/CI builds). Rejected.
- **Testcontainers / full `docker compose up` of both services.** Realistic,
  but slow, needs images built per run and hides which process failed.
- **Run the compiled ledger-service as a child process (chosen).** Same
  artifact production runs, own database, real HTTP, real auth.

## Decision

Two layers, both kept:

1. `saga.int-spec.ts`: payments on real Postgres + `FakeLedger`. Owns fault
   injection (lost answers, stalls, 5xx, breaker) and exact effect counting.
2. `e2e-real-ledger.int-spec.ts`: payments on real Postgres + the real
   ledger-service started by `test/integration/real-ledger.ts`:
   - ledger is built on demand (`nest build` when `dist` is older than `src`),
     migrated, and started as `node dist/main.js` on a free port against its
     own throwaway `ledger_test` database (compose ledger-db, 127.0.0.1:5433);
   - fresh ES256 pairs per run are shared: ledger signs user tokens, payments
     verifies them, payments signs service tokens, ledger trusts them. So the
     trust chain of ADR 0005 is exercised, not bypassed;
   - users and wallets are created through ledger's public API; balances and
     the admin reconciliation report are read back from ledger, so assertions
     are on the real books, never on payments' own view;
   - rate limits, the Kafka relay and background jobs are off in that ledger:
     they are covered by their own tests and would add flakiness.

What the e2e layer must keep covering: successful same-currency and
cross-currency transfers, someone else's `fromWalletId`, insufficient funds,
compensation (hold really released in ledger), ledger crash and restart
between hold and capture, parallel duplicate keys, and N concurrent transfers
exceeding the balance. Every test ends with `reconciliation.consistent`.

## Consequences

- + Contract drift between the packages fails a test instead of production.
- + Ledger is a black box: only its HTTP API and (for assertions only) its
  database are touched.
- − Needs two Postgres databases (payments-db 5434, ledger-db 5433) and
  `npm ci` in both packages; CI starts a second Postgres service for it.
- − The first run builds ledger (~10 s). A killed test run can leave a stray
  ledger process only if the runner itself is SIGKILLed.
- − The e2e layer cannot inject precise faults (hold expiry timing, answers
  lost after commit); those stay in the fake-ledger layer. The one fault it
  does cover is a hard process crash.

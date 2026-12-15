# P2P Ledger — стартовий репозиторій

Це стартовий каркас для тестового завдання (`ТЗ_тестове_завдання_6`). Частина
сервісів уже працює, частина — лише каркас або TODO. Повний опис завдання —
у файлі ТЗ, який ви отримали окремо.

## Що вже працює

- `apps/ledger-service` — автентифікація (register/login/refresh) і базовий
  CRUD гаманців. Балансу гаманця бракує event sourcing — це частина завдання.
- `apps/frontend` — сторінки логіну, реєстрації та список гаманців (Next.js
  App Router, Server Component + API-роут-проксі для авторизації).

## Що ще НЕ реалізовано

- `apps/payments-service` — лише каркас контролера/DTO, бізнес-логіки саги
  переказу немає (`NotImplementedException`).
- `apps/notifications-service` — порожній Nest-проєкт, лише `/health`.
- Форма переказу, split-рахунки, admin-екран на фронтенді.

## Запуск

```bash
docker-compose up --build
```

- ledger-service: http://localhost:3001
- payments-service: http://localhost:3002
- notifications-service: http://localhost:3003
- frontend: http://localhost:3000

Для локальної розробки без Docker: скопіюйте `.env.example` → `.env` у
кожному сервісі, підніміть Postgres окремо, `npm install && npm run start:dev`
у потрібному сервісі.

## Тести

```bash
cd apps/ledger-service && npm test
```

Не всі тести в репозиторії однаково надійні — це навмисно, дивись ТЗ.

## Found issues (starter code)

Each issue was reproduced by a test that was committed **red** first
(`b6d7939`), then fixed in the following commit. Line references point to the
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

### Noticed, not part of the planted issues (handled in later work)

- `getOrCreateForUser` can create duplicate wallets for one user and currency
  under concurrency (no unique `(ownerId, currency)` constraint).
- Money is handled as JS `number` (`Number(balance)`, `toFixed(2)`). Floating
  point is replaced by integer minor units in the ledger refactor.
- Hardcoded JWT secret fallbacks (`?? 'change-me-…'`) in the auth module.
- `JwtStrategy.validate` does not reject a token without `sub`. Tokens issued
  by the service always carry it, so this only matters together with a forged
  token (see the previous point). Owner checks rely on `req.user.userId`, so
  the strategy should reject such tokens; planned with the auth key changes.

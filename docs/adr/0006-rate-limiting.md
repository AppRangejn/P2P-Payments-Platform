# 0006. Rate limiting: Redis counters, per-route policy, fail open
- Status: accepted (user chose Redis + @nestjs/throttler and the scope, 2026-12-16)
- Date: 2026-12-16
- Spec: §4.3 ("rate limiting on transfer creation and on login"); ADR 0002, ADR 0005

## Context
The spec asks for limits on login and on transfer creation. Transfers are
created in payments (see the amendment below); ledger owns login, register, refresh and the
self-service deposit/withdraw rail. Several ledger instances can run, so counters
must be shared. Design constraints: limit every auth endpoint including
refresh, close the `X-Forwarded-For` bypass, never let unauthenticated junk
spend a user's budget, give internal calls no shared limit.

## Options considered
- **In-memory counters.** Per instance and lost on restart. Rejected as a real
  defence (acceptable only for a single dev instance).
- **Postgres counters.** No new dependency, but a database write in front of every
  auth request, and it ignores that compose already runs Redis "for rate limits".
- **Redis + `@nestjs/throttler` with our own storage (chosen).** The throttler gives
  named limits, per-route overrides and 429 + `Retry-After`. The ready-made Redis
  storage packages were not used: our storage is one Lua script and we need our
  own failure policy.

## Decision
- One table of limits in `src/rate-limit/rate-limit.policy.ts`:
  register 1000/h per address (backstop); login 3000/min per address (backstop) and
  10/15 min per email; refresh 10/min per token hash plus a 3000/min address backstop
  (all BFF traffic shares one address, so tight address limits would lock everyone out); deposit and withdraw 30/min per user (each route has
  its own counter).
- **Keys:** the address is the socket address. Express `trust proxy` stays off, so a
  client-supplied `X-Forwarded-For` is ignored (tested). The email is trimmed,
  lower-cased and hashed (no addresses in Redis). The user is the verified token
  subject.
- **Order:** the limiter is not a global guard. Controllers opt in with
  `@UseGuards(ThrottlerGuard)` + `@RateLimit(...)`; on money routes it runs after
  `JwtAuthGuard`, so a request with a bad token is a 401 and spends nobody's budget.
  A throttler named by no `@RateLimit` is skipped on that route.
- **Atomic:** one Lua call does INCR, expiry and blocking, so parallel requests
  cannot both take the last slot. Once a client is over the limit it is blocked for
  one window and blocked requests are not counted (hammering does not extend it).
- **Fail open.** If Redis is unreachable (250 ms command timeout, no offline queue)
  the request is allowed and a warning is logged at most every 10 s;
  `failOpenCount` records the gap. Failing closed would make login and money
  commands unavailable whenever Redis is.
- Internal (`/internal/v1`, service tokens) and admin routes are not limited here.
- `RATE_LIMIT_ENABLED=false` exists for tests and local runs only. Redis password
  comes from compose (root `.env`), never from the app's `.env.example`.

## Consequences
- Behind the BFF every ledger call comes from the BFF's address, so the address
  limits in ledger are only generous backstops. **BFF requirements:** limit per real
  client address, do not trust a client `X-Forwarded-For`, key transfers per user.
- The email limit lets anyone lock a known email out of login for 15 minutes.
  Accepted: the alternative is unlimited password guessing. The BFF's per-client
  limit and, later, counting only failed attempts can narrow this.
- During a Redis outage brute-force protection is off (alert on `failOpenCount` once
  metrics exist).
- Transfer creation limits live in payments-service and reuse this storage and
  policy shape (see the amendment below).

## Amendment 2026-12-16: payments-service
- `POST /transfers` is limited to **20 per minute per user**, same storage design
  (copied into payments, one `user` throttler), same fail-open policy, same
  production refusal of `RATE_LIMIT_ENABLED=false`.
- Redis keys are namespaced `rl:payments:*` because ledger and payments share one
  Redis and ledger's tests clear `rl:*`.
- The guard runs before the handler, so an idempotent replay also spends budget
  and a 429 has no effect (no row, no event). Clients retry a 429 with the same
  `Idempotency-Key`.
- `GET /transfers/:id` is deliberately unlimited (own rows only, polling). No
  per-address limit in payments (BFF's job, see Consequences).


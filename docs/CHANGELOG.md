# Audit rounds

Chronicle of the review and audit rounds that followed the main implementation. The README keeps the
resulting behaviour changes; this file keeps what was found, how it was tested and which existing tests changed.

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
  Left as is, on purpose: the BFF login limit is keyed by email (10/min; ledger's own is 10 per 15 min), so someone who knows an email can make that account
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


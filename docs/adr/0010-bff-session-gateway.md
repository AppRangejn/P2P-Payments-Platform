# 0010. BFF core: cookie session, CSRF, edge validation, resilient upstream client

- Status: accepted
- Date: 2026-12-17
- Spec: §2 (BFF/gateway), §4.2 Realtime/Frontend, §4.3 (validation, IDOR, rate limit, trace), §5

## Context
ADR 0002 makes a separate NestJS BFF (`apps/bff`) the only backend entry point for the
browser. This ADR fixes how: where the session lives, how CSRF is stopped, how calls to
ledger/payments/notifications fail, and what the BFF is NOT allowed to do (invent identity).

## Options considered
1. **Server-side session store (Redis)** — revocable at once; needs a session store on the hot
   path and a second source of truth next to ledger's tokens.
2. **Bearer token in JS (localStorage / memory)** — XSS reads it; rejected by project security rules.
3. **Stateless httpOnly cookies carrying ledger's tokens** — no new state; ledger keeps token
   issuing and refresh rotation.

## Decision
Option 3. `bff_at` (access, path `/`) and `bff_rt` (refresh, path `/auth` only) are httpOnly,
SameSite=Strict, Secure outside dev. Login/register/refresh are forwarded to ledger; the BFF
verifies the returned access token (ES256, public key only) before setting cookies and never
returns tokens in a body. The verified token is forwarded unchanged: services authorise again
(invariant 8), the BFF adds no user id and refuses client-sent ones (DTOs are
`forbidNonWhitelisted`, headers like `X-User-Id` are not read).
- **CSRF**: SameSite=Strict plus a global guard: state-changing methods need
  `X-Requested-With: bff` and, when an `Origin` is sent, it must be in `CORS_ORIGINS`.
- **Upstream client**: per-attempt timeout, jittered retries ONLY when repeating is safe (GET, or
  POST with an `Idempotency-Key`), a circuit breaker per service. Deposit/withdraw/transfer all REQUIRE the key (stricter than ledger), so a
  lost answer is always retry-safe; failed POSTs say "outcome unknown, retry with the same key". 5xx/network become 502/504/503; upstream
  bodies are never forwarded: 4xx keep their status with a whitelisted `{statusCode,error,message,code}` body.
- **Idempotency**: `POST /transfers` requires the key (400), format-checked, passed through unchanged.
- **Rate limits** (Redis, fail-open, `rl:bff:` namespace): login per IP and per hashed email,
  register/refresh per IP, transfers per user and IP, money per user, feed per user.
- **Observability**: the BFF starts the trace; client spans + `traceparent` to every upstream.
- Swagger at `/docs` (off by default in production).

## Consequences
- Logout clears both cookies and revokes the refresh token in ledger (`POST /auth/logout`,
  best effort: if ledger is down or rate-limits the call, the cookies are still cleared, the
  failure is logged and counted in `bff_session_revocations_total`, and the refresh token lives
  until expiry). Access tokens are stateless and expire within their TTL; immediate access
  revocation would need a deny-list or session store.
- The refresh token is replaceable only by ledger's rotation; a failed refresh (400/401/403) clears the session.
- The per-account login limit counts successful logins too: an attacker can throttle one account's logins
  (accepted against password guessing; counting only failures or keying on email+IP is the follow-up).
- Rate limits fail open when Redis is down (login keeps ledger's own throttle). Counters are per
  fixed window (burst up to 2x at a window edge).
- `Secure` cookies on `http://localhost` work in Chrome/Firefox, not Safari.
- With more time: session store with revocation, per-route response caching of non-money data,
  a typed client generated from the OpenAPI document.

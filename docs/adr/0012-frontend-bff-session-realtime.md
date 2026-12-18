# 0012. Frontend on the BFF: cookie session, ticketed WebSocket, server/client split

- Status: accepted
- Date: 2026-12-17
- Spec: §4.2 Frontend (Server Components, WebSocket, idempotent form, admin, reconnect indicator), §4.3 (XSS, CSRF), ADR 0002, 0010, 0011

## Context
The starter frontend called ledger directly, kept `accessToken`/`refreshToken` in cookies written by Next route
handlers, and rendered one static wallet list. The BFF (ADR 0010/0011) now owns the session (httpOnly cookies),
CSRF protection, validated routes, the WS ticket and the admin data.

## Options considered
1. **Next route handlers proxy everything to the BFF** — one origin for the browser, but a second hop for every
   call, and the Next server would have to forward cookies/CSRF itself; WebSocket cannot go through it anyway.
2. **Browser talks to the BFF directly, Server Components also talk to the BFF** — the BFF is the only API; cookies
   are host-scoped (not port-scoped), so the cookie set by the BFF on `localhost` also reaches the Next server.
3. **Server Actions for the transfer form** — hides the idempotency key lifecycle and cannot keep a key across a
   failed attempt; the spec asks for an explicit `Idempotency-Key`.

## Decision
Option 2. Server Components fetch over `BFF_INTERNAL_URL` forwarding the request cookies; Client Components call
`BFF_PUBLIC_URL` (read per request by the root layout, so one image fits every environment) with
`credentials: 'include'` and `X-Requested-With: bff`. No token ever reaches JavaScript, `localStorage` or a URL.
- **Session.** Middleware sends a request without the access cookie to the client page `/session/refresh`
  (the refresh cookie is scoped to the BFF's `/auth` path, so Next never sees it); that page calls
  `POST /auth/refresh` and returns, or goes to `/login`. A 401 from a Server Component takes the same path, and
  the client helper does one single-flight refresh and one retry on a 401. `next=` is accepted only as a
  same-origin path.
- **Realtime.** One `RealtimeClient` (framework-free, unit-tested) per authenticated layout: ticket -> socket ->
  first-frame auth -> `ready` -> `resume` from the last feed id. A NEW ticket for every (re)connect, jittered
  backoff capped at 30 s, 4401 = one refresh then give up, 4403/4429 and ticket 429 = at least 15 s, 4400 = stop.
  After each reconnect wallets, the feed and in-flight transfers are refetched, not only the missed pushes.
  Balance pushes are applied per wallet only when `streamVersion` is newer; minor units are converted with BigInt.
- **Money actions.** `IdempotentAttempt`: the key is created at the first submit and reused until a definite
  outcome; a network error/502/503/504 keeps it ("outcome unknown, retry is safe"); a changed body gets a new key.
- **CSP** with a per-request nonce and `strict-dynamic` is set in middleware (needs dynamic rendering, which the
  root layout forces by reading `headers()`); `connect-src` lists only self, the BFF and the WS origin.

## Consequences
- Removes the starter's `app/api/auth/*` route handlers and `lib/api.ts` (documented in the README).
- Browser and Next server need the BFF to be reachable under two addresses (public/internal).
- Cookie scoping by host only means any local app on another port of the same host receives the cookies; in
  production the frontend and BFF should sit under one registrable domain with `Secure` cookies.
- Logout revokes the refresh token through the BFF and ledger's `POST /auth/logout`, best effort (ADR 0010).
- With more time: Playwright suite in CI, generated API types from the BFF OpenAPI, a Retry-After-aware UI, removal
  of the legacy `{auth, token}` WebSocket login now that nothing uses it.

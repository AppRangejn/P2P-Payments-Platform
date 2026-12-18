# 0002. Frontend API layer: separate NestJS BFF (REST), not a GraphQL gateway

- Status: accepted
- Date: 2026-12-15
- Spec: §2 (API layer), §4.2 Frontend, §4.3, §5

## Context

The Next.js frontend needs data from ledger (wallets, balances, admin event log,
reconciliation), payments (transfers, split bills, saga status) and notifications
(activity feed, live updates). Today the Next.js route handlers call
ledger-service directly, and every backend service publishes a host port.

## Options considered

1. **Apollo Federation / GraphQL gateway** — flexible queries, one schema.
   Costs: every service becomes a subgraph; query depth/complexity limits,
   persisted queries and per-field authorisation needed to be safe; HTTP caching
   harder; the money mutations need idempotency headers that GraphQL handles
   awkwardly.
2. **Next.js route handlers as the BFF** — no extra service, but mixes UI
   deployment with backend concerns (service credentials, retries, circuit
   breakers, rate limiting) and scales together with SSR.
3. **Separate NestJS BFF service (`apps/bff`)** — REST endpoints shaped for the
   screens.

## Decision

Option 3: a separate NestJS BFF, the **only** backend entry point for the browser.

- **Security**: backend services are reachable only on the internal compose
  network (no host ports outside dev overrides). The BFF owns the session
  cookies (httpOnly, Secure, SameSite), refresh-token rotation, CSRF protection,
  CORS allow-list, input validation and rate limiting (Redis-backed, per user and
  per IP) for login and transfer creation. It forwards the user's access token
  (verified with the ledger's public key, see auth notes) and never trusts
  client-sent user ids.
- **Idempotency**: `POST /transfers` requires `Idempotency-Key` from the client
  and passes it through unchanged to payments-service, which enforces it.
- **Aggregation & performance**: parallel fan-out to services with per-call
  timeouts, retries with backoff and circuit breakers; partial responses with
  explicit degraded sections instead of failing the whole page; short-TTL caching
  only for non-money data (e.g. FX rates).
- **Realtime**: the browser connects to notifications-service WebSocket directly,
  using a short-lived (≈30 s) single-use ticket issued by the BFF. WebSocket load
  scales independently of the BFF; notifications instances share fan-out via
  Redis pub/sub. On reconnect the client re-fetches current state through the BFF.
- **Observability**: the BFF starts the trace for every browser request;
  `traceparent` is propagated to all downstream calls.
- Next.js keeps Server Components / Server Actions / route handlers, but they talk
  only to the BFF (server-side, internal URL).
- REST + OpenAPI (Swagger) for the BFF; the frontend uses a small hand-written
  client (`lib/bff-client.ts`), generating types from the OpenAPI document is a
  possible follow-up.

## Consequences

- + Smallest public attack surface; one place for authN, rate limiting, CSRF.
- + Stateless, horizontally scalable; no GraphQL complexity-attack surface.
- − One more service and hop (~1–3 ms inside the network); endpoints must evolve
  with the screens.
- − Existing frontend route handlers (`/api/auth/*`) are replaced by calls to the BFF (ADR 0012) —
  a documented change to the starter's frontend wiring, not a rewrite of auth.

# 0009. Notifications: Kafka consumers, activity feed, WebSocket push
- Status: accepted
- Date: 2026-12-17
- Spec: §4.1 (notifications = events -> WS + feed), §4.2 (real time, reconnect gets current state), §4.3 (idempotent consumers, trace through the queue), §5

## Context
Payments and ledger publish events through their outboxes (ADR 0001). The user
must see transfer progress and balance changes live, have an activity feed they
can filter, and after a lost WebSocket get the real state, not only the pushes
they missed. Everything read from the broker is untrusted input. Browsers reach
the service through the BFF (ADR 0002), which issues the WebSocket tickets
(ADR 0011).

## Decision
- **Consumer** (`@confluentinc/kafka-javascript`, group `notifications-service`),
  manual offset commit AFTER the database commit: at-least-once delivery plus a
  dedupe table = exactly-once effect. Per event: validate envelope + payload ->
  one transaction (`INSERT processed_events ... ON CONFLICT DO NOTHING`, then
  feed rows) -> commit offset -> live push.
- **Failure classes.** Transient (DB, timeout): retry the SAME message with capped
  backoff + jitter, partition blocked meanwhile, never skipped. Permanent
  (invalid JSON/payload, unsupported `schemaVersion` of a known type): copy to
  `<topic>.dlq` with reason headers, then commit, so a poison message cannot block
  a partition. Unknown event type: acked and counted (forward compatible).
- **Stored vs pushed.** Stored (feed, filterable): `transfer.created`,
  `transfer.completed`, `transfer.failed`, `transfer.received` (recipient, in their
  own currency) and the split-bill items `split.requested|paid|settled|overdue` (ADR 0013). Live-only: saga status and `BalanceChanged` (high volume; truth is
  in payments/ledger; no dedupe row needed, pushes are idempotent for clients via
  `streamVersion`/state). No balance read model here: it could drift from ledger;
  the client refetches balances through the BFF on reconnect.
- **Reconnect.** Feed ids (bigserial) are cursors. `{type:'resume', afterId}`
  replays missed rows (paged, `hasMore`); live messages arriving meanwhile are held
  and de-duplicated by id. Same data over REST: `GET /activity?after=`.
- **WebSocket auth.** The first message is `{type:'auth', ticket}` (single-use BFF
  ticket, ADR 0011); a legacy `{type:'auth', token}` login with the ES256 access
  token (never in the URL) exists behind `WS_TOKEN_AUTH_ENABLED`, off by default.
  Same verifier as REST (algorithm/iss/aud pinned, `kid` lookup, `exp` required),
  5 s auth deadline, socket closed when the token expires (client reconnects +
  resumes). Strict protocol (unknown fields = close), 4 KiB frames, text only,
  message rate limit, per-user and unauthenticated-socket caps, Origin allow-list,
  ping/pong. The user id always comes from the token.
- **Multi-instance.** Redis pub/sub channel per user, subscribed only while the
  instance holds a socket of that user; publish failure is non-fatal (feed is the
  source). Without Redis (dev/tests) fan-out is in-process; production requires Redis.
- Observability (ADR 0008): `consume <topic>` span parented on the message
  `traceparent`, `live.publish` child span, pino logs with trace id, metrics
  `events_consumed_total`, `ws_connections`, `ws_push_total`.

## Consequences
- Failure modes: a long DB outage blocks consumption (by design) and, beyond
  `max.poll.interval.ms`, triggers a rebalance and redelivery (safe: deduped); a
  Redis outage loses cross-instance pushes until clients resume; a duplicate
  event is not re-pushed (the first delivery did, or the client resumes).
- `processed_events` is pruned after 14 days; it must stay longer than Kafka
  retention or a replay would look new.
- Update (ADR 0011): the BFF now issues single-use tickets; raw-token login is behind WS_TOKEN_AUTH_ENABLED.
- Deviation from ADR 0002 wording (closed by ADR 0011): token-in-first-message instead of a BFF ticket;
  the `Authenticator` seam stays in one method (`verify`), so the ticket replaces it.
- Deploy order: upgrade consumers before producers bump `schemaVersion`
  (unsupported version -> DLQ). Poison data (bad `occurredAt`, Postgres data
  exceptions) is permanent -> DLQ, never an endless retry.
- With more time: DLQ replay tool, consumer-lag metric, per-instance
  connection limit by IP, sender/recipient display names via the BFF,
  partitioned feed table.

# 0001. Domain event broker: Apache Kafka (KRaft) + transactional outbox

- Status: accepted
- Date: 2026-12-15
- Spec: §2 (Queues / Events), §4.3, §5

## Context

Services exchange domain events (`TransferCompleted`, `HoldReleased`,
`SplitShareOverdue`, ...) asynchronously. Requirements that drive the choice:

- No lost or duplicated money effects: at-least-once delivery + idempotent
  consumers, events published atomically with the DB change that caused them.
- Per-entity ordering (all events of one wallet / one transfer in order).
- Replay: a new or rebuilt read model (activity feed, notifications) must be able
  to re-consume history.
- Horizontal scale for future load without redesign.
- Trace context propagation (OpenTelemetry) through the broker.
- Authenticated, authorised access per service.

## Options considered

| | Kafka (KRaft) | RabbitMQ | Redis Streams |
|---|---|---|---|
| Ordering | per partition key | per queue, lost with competing consumers | per stream |
| Replay / retention | native, configurable | no (messages deleted on ack; Streams plugin aside) | yes, memory-bound |
| Throughput / scale-out | highest, partitions + consumer groups | good, vertical mostly | good, memory-bound, single-threaded |
| Durability | replicated log on disk | quorum queues | AOF/RDB, weaker by default |
| Security | TLS, SASL (SCRAM/OAUTHBEARER), per-topic ACLs | TLS, users, vhost permissions | ACL users, TLS; coarse |
| Ops in compose | 1 container (KRaft, no ZooKeeper) | 1 container | 1 container |
| Delayed retries / DLQ | via retry topics (app-level) | native (DLX, TTL) | app-level |

## Decision

Apache Kafka in KRaft mode (`apache/kafka` image, single broker in compose;
replication factor 3 in a real deployment).

- **Outbox**: each service writes events into an `outbox` table in the same DB
  transaction as its state change; a relay publishes them to Kafka and marks
  them sent. Producer is idempotent (`enable.idempotence=true`, `acks=all`).
- **Topics** per bounded context, e.g. `ledger.events.v1`, `payments.events.v1`;
  message key = aggregate id (wallet id / transfer id) for ordering.
- **Envelope**: `eventId`, `type`, `schemaVersion`, `aggregateId`, `occurredAt`,
  `payload`; W3C `traceparent` / `tracestate` in Kafka headers.
- **Consumers**: consumer group per service, manual commit after the DB
  transaction that records `processed_events(event_id)` + the side effect.
  Failures go to `<topic>.retry.<n>` with backoff, then `<topic>.dlq`.
- **Security**: SASL/SCRAM user per service + topic ACLs (a service can only
  write its own topics and read what it consumes); TLS outside the local compose
  network. In local compose a PLAINTEXT listener inside the private network is
  acceptable and documented.
- **Client**: `@confluentinc/kafka-javascript` (maintained, librdkafka-based,
  KafkaJS-compatible API); fall back to `kafkajs` only if the native build is a
  problem in Alpine images. OTel instrumentation is applied in either case.

Synchronous commands from the saga (`payments → ledger`: place / capture / release
hold) stay HTTP with timeout + retry + circuit breaker, as the spec asks; Kafka
carries facts (events), not commands.

## Consequences

- + Replayable log fits event sourcing: read models in other services can be
  rebuilt; scales by adding partitions/consumers.
- + Strong, granular security model (per-service credentials and ACLs).
- − Heavier than RabbitMQ in memory (~0.5–1 GB for the broker); delayed retries
  and DLQ are application code (retry topics).
- − Exactly-once is not assumed: correctness relies on the outbox + idempotent
  consumers, which the spec requires anyway.
- Redis is still used for things Kafka is not for (see ADR 0002): rate-limit
  counters, WebSocket fan-out between notification instances, FX rate cache.

## Amendment 2026-12-16: relay design (implemented in ledger-service)

- **Single active relay** per service database, enforced with
  `pg_try_advisory_xact_lock` in the batch transaction (not `SKIP LOCKED`:
  competing relays would break per-key order). Ordering is by outbox `id`;
  per account this equals commit order because the outbox row is inserted
  under the account lock.
- **Delivery**: at-least-once. Rows are marked published in the same
  transaction that awaited the broker ack; duplicates are possible only if the
  commit is lost after the ack. Consumers dedupe by `eventId`.
- **Envelope** as above, with `aggregateId` = Kafka key and
  `occurredAt` = outbox row creation time; stored headers are copied to Kafka
  headers, routing headers (`event-id`, `event-type`, `schema-version`) win.
- `@confluentinc/kafka-javascript` works on `node:20-alpine`; no fallback to
  kafkajs was needed.

## Amendment 2026-12-16: outbox retention

Published outbox rows are deleted by the ledger's retention job after
`OUTBOX_RETENTION_HOURS` (default 7 days); unpublished rows are never deleted.
Kafka, not the outbox table, is the durable log consumers replay from, and the
event store can regenerate any message. See README "Retention".


## Amendment 2026-12-16: relay in payments-service

payments-service publishes its own outbox (`payments.events.v1`, key =
transfer id) with the same relay as ledger. Decisions:

- **Copied, not shared.** Services are independent packages (no shared
  workspace, Docker builds break on cross-app imports), so the relay code is
  duplicated per service like the other contracts. The two copies must stay
  behaviourally identical; a divergence is a bug in one of them.
- **Ordering per transfer** holds for the same reason as in ledger: every
  outbox insert happens in the transaction that changes the transfer row, after
  its version-checked `UPDATE`, so two transitions of one transfer cannot
  commit out of id order. `TransferCreated` is written by the one inserting
  transaction. Cross-transfer order is not promised.
- **A Kafka outage never stalls the saga**: the saga only writes outbox rows.
- **Retention:** payments deletes published outbox rows with its own retention
  job, like ledger (see README "Payments service: rate limit, retention, CI").

## Implementation notes (2026-12-18)

- **Consumer failures.** Transient errors retry the same message in place with
  capped backoff and jitter (the partition waits, so order is kept); permanent
  errors go straight to `<topic>.dlq`. Separate `<topic>.retry.<n>` topics are
  not used.
- **Security.** The compose broker uses a PLAINTEXT listener inside the private
  network; SASL/SCRAM, ACLs and TLS are required before using another broker.
- **Redis** carries rate-limit counters, WebSocket ticket replay markers and
  WebSocket fan-out between notifications instances. FX rates are a static
  table in payments, not a Redis cache.

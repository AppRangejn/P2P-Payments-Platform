# 0008. Observability: OpenTelemetry + Jaeger + pino + prom-client
- Status: accepted
- Date: 2026-12-17
- Spec: §2 (OTel), §4.3 (trace across HTTP -> queue -> service, structured logs with trace id, `/metrics`), §8 (observability 10%)

## Context
A transfer crosses payments (HTTP, background saga), ledger (HTTP) and Kafka
(outbox -> consumers). The spec wants one trace id along that whole chain,
JSON logs carrying it, Prometheus metrics, and later an admin dashboard with
recent traces and per-step saga timings. The saga runs in a worker with no
request, so the trace context must be persisted, not just propagated in memory.

## Options considered
- **OTel SDK + Jaeger all-in-one (OTLP/HTTP), pino, prom-client** - standard,
  vendor-neutral, Jaeger has a query API the BFF can proxy for the dashboard.
- **Add an OTel Collector in front of Jaeger** - useful for sampling/fan-out,
  but one more container with nothing to configure yet (spec: optional).
- **Zipkin / Tempo+Grafana** - same instrumentation, heavier or less convenient
  query API for a custom dashboard.
- **Hand-rolled correlation ids only** - no spans, no timings; fails the spec.

## Decision
- Per service `src/observability/` (duplicated, no cross-app imports): `tracing.ts`
  (NodeSDK, OTLP/HTTP, http + pg + ioredis instrumentations, started as the first
  import of `main.ts`), `trace-context.ts`, `logging.ts`, `metrics.ts`.
- Tracing is opt-in: only with `OTEL_EXPORTER_OTLP_ENDPOINT` set and
  `OTEL_SDK_DISABLED != true`; otherwise every API call is a no-op, so tests
  and local runs need no collector. Compose points both services at Jaeger.
- Payments stores the creating request's `traceparent` in `transfers.traceparent`
  (migration). Each saga step runs in a span `saga.<STATE>` parented on it; the
  ledger HTTP call injects `traceparent`, so ledger spans join the same trace.
- Events carry the trace through Kafka via the outbox `headers` column (already
  forwarded by the relays): payments writes the active step's context, ledger
  writes the active request's context. kafkajs auto-instrumentation is NOT used:
  the relay publishes later and elsewhere, so the stored header is the correct
  parent; consumers extract it (done with the notifications consumers).
- Logs: `nestjs-pino`, JSON, `service`, `trace_id`, `span_id`, `correlation_id`;
  `authorization`/cookies redacted; request bodies and query strings never logged.
- Metrics: `prom-client` at `GET /metrics` (default process metrics; payments adds
  `saga_step_duration_seconds{step,outcome}` and `transfers_finished_total{state}`).
  Labels hold no user/wallet ids.

## Consequences
- Failure modes: an unreachable Jaeger drops spans silently (export is async and
  best-effort) and never affects money paths; in-memory Jaeger loses traces on
  restart; `/metrics` shares the API port, so it is private only because compose
  binds to 127.0.0.1 (production must not route it through the ingress).
- Transfers created before the migration, or untraced, start a fresh trace per step.
- Spans are not sampled (100%); fine at this scale, needs a sampler/collector later.
- Deviation from the plan: notifications-service is not instrumented yet; it is
  an empty stub and gets logger, `/metrics` and trace extraction together with
  its consumers.
- With more time: OTel Collector with tail sampling, Grafana dashboards and
  alerts on breaker state / outbox lag, exemplars linking metrics to traces,
  persistent trace storage, `/metrics` on a separate internal port.

import { Controller, Get, Header } from '@nestjs/common';
import { Counter, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * One registry per process (ADR 0008): default process metrics plus BFF
 * counters. Labels are bounded enums: no user, wallet or transfer ids.
 */
export const registry = new Registry();
collectDefaultMetrics({ register: registry });

export const upstreamRequests = new Counter({
  name: 'bff_upstream_requests_total',
  help: 'Calls to upstream services by outcome (ok|error_5xx|timeout|network_error|circuit_open)',
  labelNames: ['upstream', 'outcome'] as const,
  registers: [registry],
});

export const sessionRevocations = new Counter({
  name: 'bff_session_revocations_total',
  help: 'Server-side refresh-token revocations on logout (revoked|failed). A failure leaves the token valid until it expires',
  labelNames: ['outcome'] as const,
  registers: [registry],
});

export const rateLimited = new Counter({
  name: 'bff_rate_limited_total',
  help: 'Requests refused with 429, by policy name',
  labelNames: ['policy'] as const,
  registers: [registry],
});

export const rateLimitFailOpen = new Counter({
  name: 'bff_rate_limit_fail_open_total',
  help: 'Requests let through because Redis was unavailable',
  registers: [registry],
});

/**
 * Prometheus scrape endpoint. Unauthenticated by convention and shares the
 * API port, so it is only as private as that port: compose binds it to
 * 127.0.0.1; a real deployment must not route /metrics through the public
 * ingress.
 */
@Controller('metrics')
export class MetricsController {
  @Get()
  @Header('Cache-Control', 'no-store')
  async scrape(): Promise<string> {
    return registry.metrics();
  }
}

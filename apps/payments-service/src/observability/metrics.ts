import { ApiExcludeController } from '@nestjs/swagger';
import { Controller, Get, Header } from '@nestjs/common';
import {
  Counter,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';

/**
 * One registry per process (ADR 0008): default process metrics plus the
 * saga metrics below. Module-level, so every importer shares the same series.
 */
export const registry = new Registry();
collectDefaultMetrics({ register: registry });

export const sagaStepDuration = new Histogram({
  name: 'saga_step_duration_seconds',
  help: 'Duration of one transfer saga step attempt',
  labelNames: ['step', 'outcome'] as const,
  buckets: [0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const transfersFinished = new Counter({
  name: 'transfers_finished_total',
  help: 'Transfers that reached a terminal state',
  labelNames: ['state'] as const,
  registers: [registry],
});

/**
 * Prometheus scrape endpoint. Unauthenticated by convention and shares the
 * API port, so it is only as private as that port: compose binds it to
 * 127.0.0.1; a real deployment must not route /metrics through the public
 * ingress. Labels carry no user or wallet ids (no PII, bounded cardinality).
 */
@ApiExcludeController()
@Controller('metrics')
export class MetricsController {
  @Get()
  @Header('Cache-Control', 'no-store')
  async scrape(): Promise<string> {
    return registry.metrics();
  }
}

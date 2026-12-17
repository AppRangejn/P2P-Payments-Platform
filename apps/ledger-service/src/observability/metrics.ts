import { Controller, Get, Header } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Registry, collectDefaultMetrics } from 'prom-client';

/**
 * One registry per process (ADR 0008): default process metrics.
 * Module-level, so every importer shares the same series.
 */
export const registry = new Registry();
collectDefaultMetrics({ register: registry });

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

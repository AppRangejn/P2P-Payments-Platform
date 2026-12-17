import { Controller, Get, Header } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Counter, Gauge, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * One registry per process (ADR 0008): default process metrics plus the
 * consumer / WebSocket metrics below. Labels are bounded enums (topic, event
 * type, outcome): no user, wallet or transfer ids.
 */
export const registry = new Registry();
collectDefaultMetrics({ register: registry });

export const eventsConsumed = new Counter({
  name: 'events_consumed_total',
  help: 'Kafka events handled, by outcome (applied|duplicate|ignored|dlq|retry)',
  labelNames: ['topic', 'type', 'outcome'] as const,
  registers: [registry],
});

export const wsConnections = new Gauge({
  name: 'ws_connections',
  help: 'Open authenticated WebSocket connections on this instance',
  registers: [registry],
});

export const wsPushed = new Counter({
  name: 'ws_push_total',
  help: 'Live messages written to WebSocket clients',
  labelNames: ['kind'] as const,
  registers: [registry],
});

/**
 * Prometheus scrape endpoint. Unauthenticated by convention and shares the
 * API port, so it is only as private as that port: compose binds it to
 * 127.0.0.1; a real deployment must not route /metrics through the public
 * ingress.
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

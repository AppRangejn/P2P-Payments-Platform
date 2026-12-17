import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CircuitBreaker } from './circuit-breaker';
import { UpstreamClient } from './upstream.client';

/** The three backend services the BFF talks to (ADR 0002), one breaker each. */
@Injectable()
export class Upstreams {
  readonly ledger: UpstreamClient;
  readonly payments: UpstreamClient;
  readonly notifications: UpstreamClient;
  /** Read-only trace queries for the admin dashboard. */
  readonly jaeger: UpstreamClient;

  constructor(config: ConfigService) {
    const make = (name: string, urlKey: string) =>
      new UpstreamClient({
        name,
        baseUrl: config.getOrThrow<string>(urlKey).replace(/\/+$/, ''),
        timeoutMs: Number(config.get('UPSTREAM_TIMEOUT_MS') ?? 5000),
        retries: Number(config.get('UPSTREAM_RETRIES') ?? 2),
        breaker: new CircuitBreaker({
          failureThreshold: Number(config.get('BREAKER_FAILURES') ?? 5),
          openMs: Number(config.get('BREAKER_OPEN_MS') ?? 10000),
        }),
      });
    this.ledger = make('ledger', 'LEDGER_SERVICE_URL');
    this.payments = make('payments', 'PAYMENTS_SERVICE_URL');
    this.notifications = make('notifications', 'NOTIFICATIONS_SERVICE_URL');
    this.jaeger = make('jaeger', 'JAEGER_QUERY_URL');
  }
}

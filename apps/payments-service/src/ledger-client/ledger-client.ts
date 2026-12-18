import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ServiceTokenSigner } from '../auth/service-token-signer';
import { Currency } from '../money/currencies';
import { CircuitBreaker } from './circuit-breaker';
import { injectTraceHeaders } from '../observability/trace-context';
import {
  LedgerOutcome,
  breakerOpenFor,
  classifyResponse,
  isTransportFailure,
  networkFailure,
  timeoutFailure,
} from './ledger-outcome';

/** Identity and tracing of one saga call. */
export interface LedgerCallContext {
  /** Transfer owner: becomes `act.sub` of the service token. */
  ownerId: string;
  correlationId: string;
}

export interface HoldRequest {
  holdId: string;
  accountId: string;
  /** Decimal string in major units, as ledger's API expects. */
  amount: string;
  currency: Currency;
  expiresInSeconds: number;
  reference: string;
}

export interface CaptureRequest {
  toAccountId: string;
  credit?: { amount: string; currency: Currency };
  fx?: { rate: string; quoteId: string };
}

/**
 * HTTP client for ledger's internal API (ADR 0004/0005).
 *
 * Every method returns a `LedgerOutcome` and never throws for an upstream
 * problem: the saga must tell "definitely no" from "do not know", and an
 * exception would blur that. Safety properties:
 *
 * - hard timeout per call (the answer is then UNKNOWN, i.e. transient);
 * - circuit breaker around all calls; open = nothing is sent;
 * - a fresh 60 s service token per call, `act.sub` = persisted owner;
 * - the caller supplies a deterministic Idempotency-Key, so a retry after an
 *   unknown outcome replays the stored result instead of acting twice;
 * - upstream bodies are only parsed for the domain code / success fields,
 *   never logged or forwarded to users.
 */
@Injectable()
export class LedgerClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly breaker: CircuitBreaker;

  constructor(
    config: ConfigService,
    private readonly signer: ServiceTokenSigner,
  ) {
    this.baseUrl = config
      .getOrThrow<string>('LEDGER_SERVICE_URL')
      .replace(/\/+$/, '');
    this.timeoutMs = config.getOrThrow<number>('LEDGER_TIMEOUT_MS');
    this.breaker = new CircuitBreaker({
      failureThreshold: config.getOrThrow<number>('LEDGER_BREAKER_THRESHOLD'),
      openMs: config.getOrThrow<number>('LEDGER_BREAKER_OPEN_MS'),
    });
  }

  get breakerState(): 'closed' | 'open' | 'half-open' {
    return this.breaker.state;
  }

  /** Finds the recipient's account in `currency` (opens it on first need). */
  resolveByEmail(
    email: string,
    currency: Currency,
    ctx: LedgerCallContext,
  ): Promise<LedgerOutcome> {
    return this.post('/internal/v1/accounts/resolve', { email, currency }, ctx);
  }

  placeHold(
    req: HoldRequest,
    idempotencyKey: string,
    ctx: LedgerCallContext,
  ): Promise<LedgerOutcome> {
    return this.post('/internal/v1/holds', req, ctx, idempotencyKey);
  }

  releaseHold(
    holdId: string,
    reason: 'saga_compensation' | 'saga_timeout',
    idempotencyKey: string,
    ctx: LedgerCallContext,
  ): Promise<LedgerOutcome> {
    return this.post(
      `/internal/v1/holds/${encodeURIComponent(holdId)}/release`,
      { reason },
      ctx,
      idempotencyKey,
    );
  }

  captureHold(
    holdId: string,
    req: CaptureRequest,
    idempotencyKey: string,
    ctx: LedgerCallContext,
  ): Promise<LedgerOutcome> {
    return this.post(
      `/internal/v1/holds/${encodeURIComponent(holdId)}/capture`,
      req,
      ctx,
      idempotencyKey,
    );
  }

  private async post(
    path: string,
    body: unknown,
    ctx: LedgerCallContext,
    idempotencyKey?: string,
  ): Promise<LedgerOutcome> {
    const gate = this.breaker.acquire();
    if (!gate.allowed) return breakerOpenFor(gate.retryInMs);

    // From here on the breaker MUST hear about the result (a half-open probe
    // is otherwise stuck "in flight" forever), hence the single exit below.
    const outcome = await this.send(path, body, ctx, idempotencyKey);
    if (isTransportFailure(outcome)) this.breaker.failure(gate.epoch);
    else this.breaker.success(gate.epoch);
    return outcome;
  }

  private async send(
    path: string,
    body: unknown,
    ctx: LedgerCallContext,
    idempotencyKey?: string,
  ): Promise<LedgerOutcome> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.signer.sign(ctx.ownerId)}`,
          'X-Correlation-Id': ctx.correlationId,
          // W3C trace context: the ledger span joins the saga step's trace.
          ...injectTraceHeaders({}),
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
        // Never follow a redirect with a bearer token attached.
        redirect: 'error',
      });
      // The body is read under the same timeout: a stalled body is an
      // unknown outcome like any other.
      const text = await res.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = undefined;
      }
      return classifyResponse(res.status, parsed);
    } catch (e) {
      return controller.signal.aborted ||
        (e instanceof Error && e.name === 'AbortError')
        ? timeoutFailure
        : networkFailure;
    } finally {
      clearTimeout(timer);
    }
  }
}

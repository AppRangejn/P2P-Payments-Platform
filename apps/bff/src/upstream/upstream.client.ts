import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { injectTraceHeaders, withSpan } from '../observability/trace-context';
import { upstreamRequests } from '../observability/metrics';
import { CircuitBreaker } from './circuit-breaker';

export interface UpstreamOptions {
  name: string;
  baseUrl: string;
  timeoutMs: number;
  /** Extra attempts, only for calls that are safe to repeat. */
  retries: number;
  breaker: CircuitBreaker;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}

export interface UpstreamRequest {
  method: 'GET' | 'POST';
  /** Path with its query string already built by the caller. */
  path: string;
  /** The user's access token, forwarded as is (never a client-sent user id). */
  token?: string;
  body?: unknown;
  /** A POST with an Idempotency-Key is safe to repeat; one without is not. */
  idempotencyKey?: string;
  correlationId?: string;
  /**
   * The upstream answers this call with no body on success (e.g. 204). Only
   * then is an empty 2xx a success; otherwise an empty 2xx POST answer is
   * "applied but unusable" (the caller has no id to poll).
   */
  emptyBodyOk?: boolean;
}

export interface UpstreamResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

/** Response headers worth forwarding to the browser; everything else is dropped. */
export const FORWARDED_RESPONSE_HEADERS = [
  'idempotent-replayed',
  'location',
  'x-correlation-id',
  'retry-after',
] as const;

const MAX_BODY_BYTES = 1024 * 1024;

/**
 * A failed POST may still have been applied (the answer was lost). The browser
 * must be told so: it should retry with the SAME Idempotency-Key (or look the
 * result up), never assume "nothing happened".
 */
const OUTCOME_UNKNOWN =
  'The outcome is unknown: retry with the same Idempotency-Key, or check the result before trying again';

/**
 * One upstream service as seen by the BFF (ADR 0010): a timeout per attempt,
 * bounded retries with jittered backoff ONLY when repeating is safe, a circuit
 * breaker, a client span and `traceparent` propagation.
 *
 * Failure model:
 *  - 2xx/3xx/4xx are answers: the breaker counts them as success and the
 *    caller receives them (4xx are domain results, not outages);
 *  - network error / timeout / 5xx are failures: retried when safe, then
 *    502/504 to the browser; the upstream body is never forwarded.
 * A money POST without an Idempotency-Key is sent exactly once: after a
 * timeout the outcome is unknown, so repeating could duplicate it.
 */
export class UpstreamClient {
  private readonly logger = new Logger(`Upstream:${this.options.name}`);
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly doFetch: typeof fetch;

  constructor(private readonly options: UpstreamOptions) {
    this.sleep =
      options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.doFetch = options.fetchImpl ?? fetch;
  }

  get breakerState(): string {
    return this.options.breaker.state;
  }

  async request(req: UpstreamRequest): Promise<UpstreamResponse> {
    const { name } = this.options;
    const repeatable = req.method === 'GET' || req.idempotencyKey !== undefined;
    const attempts = repeatable ? 1 + this.options.retries : 1;

    return withSpan(
      `upstream ${name}`,
      undefined,
      { 'peer.service': name, 'http.request.method': req.method },
      async () => {
        let last: 'timeout' | 'unavailable' = 'unavailable';
        let badBody = false;
        for (let attempt = 0; attempt < attempts; attempt++) {
          const gate = this.options.breaker.acquire();
          if (!gate.allowed) {
            upstreamRequests.inc({ upstream: name, outcome: 'circuit_open' });
            this.unavailable(
              gate.retryInMs,
              req.method === 'POST' && attempt > 0,
            );
          }
          try {
            const res = await this.attempt(req);
            if (res.status >= 500) {
              // A 5xx is an outage signal, never a result to show the user.
              this.options.breaker.failure();
              last = 'unavailable';
              upstreamRequests.inc({ upstream: name, outcome: 'error_5xx' });
            } else if (
              req.method === 'POST' &&
              res.status >= 200 &&
              res.status < 300 &&
              res.body === undefined &&
              !req.emptyBodyOk
            ) {
              // Applied (2xx) but the answer is unusable (not JSON / too big):
              // the caller would get no id to poll, so say the result is unknown.
              this.options.breaker.success();
              upstreamRequests.inc({ upstream: name, outcome: 'bad_body' });
              badBody = true;
            } else {
              this.options.breaker.success();
              upstreamRequests.inc({ upstream: name, outcome: 'ok' });
              return res;
            }
          } catch (err) {
            this.options.breaker.failure();
            last =
              (err as Error).name === 'TimeoutError'
                ? 'timeout'
                : 'unavailable';
            upstreamRequests.inc({
              upstream: name,
              outcome: last === 'timeout' ? 'timeout' : 'network_error',
            });
          }
          if (badBody) {
            // Thrown outside the try block: this is not a transport failure, so
            // it must neither be retried nor counted against the breaker.
            throw new BadGatewayException(
              `${name} answered without a usable body. ${OUTCOME_UNKNOWN}`,
            );
          }
          if (attempt + 1 < attempts) {
            // Full jitter, capped: avoids synchronised retry storms.
            await this.sleep(
              Math.floor(Math.random() * Math.min(1000, 100 * 2 ** attempt)) +
                1,
            );
          }
        }
        trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR });
        this.logger.warn(`${name} ${req.method} failed (${last})`);
        const hint = req.method === 'POST' ? `. ${OUTCOME_UNKNOWN}` : '';
        throw last === 'timeout'
          ? new GatewayTimeoutException(`${name} did not answer in time${hint}`)
          : new BadGatewayException(`${name} is unavailable${hint}`);
      },
    );
  }

  private unavailable(retryInMs: number, post: boolean): never {
    throw new HttpException(
      {
        statusCode: 503,
        error: 'Service Unavailable',
        message: `${this.options.name} is temporarily unavailable${post ? `. ${OUTCOME_UNKNOWN}` : ''}`,
        retryAfterSeconds: Math.ceil(retryInMs / 1000),
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
  }

  private async attempt(req: UpstreamRequest): Promise<UpstreamResponse> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (req.body !== undefined) headers['Content-Type'] = 'application/json';
    if (req.token) headers.Authorization = `Bearer ${req.token}`;
    if (req.idempotencyKey) headers['Idempotency-Key'] = req.idempotencyKey;
    if (req.correlationId) headers['X-Correlation-Id'] = req.correlationId;
    injectTraceHeaders(headers);

    const res = await this.doFetch(`${this.options.baseUrl}${req.path}`, {
      method: req.method,
      headers,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      signal: AbortSignal.timeout(this.options.timeoutMs),
      redirect: 'error',
    });
    return {
      status: res.status,
      headers: res.headers,
      body: await readJson(res),
    };
  }
}

/**
 * Bounded JSON read; anything that is not JSON or is over the cap becomes
 * `undefined`. The cap holds for chunked answers without a content-length too:
 * the stream is cancelled as soon as it is exceeded.
 */
async function readJson(res: Response): Promise<unknown> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!res.body) return undefined;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

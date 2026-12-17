import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
} from '@opentelemetry/api';

const TRACER = 'notifications-service';

/** W3C `traceparent` of the active span, or undefined when not tracing. */
export function currentTraceparent(): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent;
}

/** Adds `traceparent` to outgoing headers (no-op when there is no active span). */
export function injectTraceHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  propagation.inject(context.active(), headers);
  return headers;
}

/**
 * Runs `fn` inside a span that continues the stored trace of a transfer. The
 * saga is driven by a background worker, so there is no request context: the
 * `traceparent` saved at creation is the only link back to the original
 * HTTP request. A missing/invalid value just starts a fresh trace.
 */
export async function withSpan<T>(
  name: string,
  parentTraceparent: string | null | undefined,
  attributes: Attributes,
  fn: () => Promise<T>,
): Promise<T> {
  const parent = parentTraceparent
    ? propagation.extract(ROOT_CONTEXT, { traceparent: parentTraceparent })
    : context.active();
  const span = trace
    .getTracer(TRACER)
    .startSpan(name, { kind: SpanKind.INTERNAL, attributes }, parent);
  try {
    return await context.with(trace.setSpan(parent, span), fn);
  } catch (e) {
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: e instanceof Error ? e.name : 'error',
    });
    throw e;
  } finally {
    span.end();
  }
}

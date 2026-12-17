import { context, propagation, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  TracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace';
import {
  currentTraceparent,
  injectTraceHeaders,
  resolveTraceparent,
  withSpan,
} from './trace-context';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN_ID = '00f067aa0ba902b7';
const STORED = `00-${TRACE_ID}-${PARENT_SPAN_ID}-01`;

describe('trace-context', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });

  beforeAll(() => {
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    trace.setGlobalTracerProvider(provider);
    // NodeSDK registers this in production; the test has no SDK.
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  });
  afterAll(async () => {
    context.disable();
    trace.disable();
    propagation.disable();
    await provider.shutdown();
  });
  beforeEach(() => exporter.reset());

  it('is a no-op without an active span', () => {
    expect(currentTraceparent()).toBeUndefined();
    expect(injectTraceHeaders({ a: 'b' })).toEqual({ a: 'b' });
  });

  it('continues the stored trace: same trace id, stored span as parent', async () => {
    await withSpan(
      'saga.CREATED',
      STORED,
      { 'transfer.id': 't1' },
      async () => {
        // Inside the step, outgoing calls and events carry the step's context.
        const tp = currentTraceparent();
        expect(tp).toMatch(new RegExp(`^00-${TRACE_ID}-[0-9a-f]{16}-01$`));
        expect(tp).not.toContain(PARENT_SPAN_ID);
        expect(injectTraceHeaders({}).traceparent).toBe(tp);
      },
    );
    const [span] = exporter.getFinishedSpans();
    expect(span.name).toBe('saga.CREATED');
    expect(span.spanContext().traceId).toBe(TRACE_ID);
    expect(span.parentSpanContext?.spanId).toBe(PARENT_SPAN_ID);
    expect(span.attributes['transfer.id']).toBe('t1');
  });

  it('starts a fresh trace for a missing or malformed traceparent', async () => {
    await withSpan('a', undefined, {}, async () => undefined);
    await withSpan('b', 'garbage', {}, async () => undefined);
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    for (const s of spans) {
      expect(s.spanContext().traceId).not.toBe(TRACE_ID);
      expect(s.parentSpanContext).toBeUndefined();
    }
  });

  it('records the error status and rethrows', async () => {
    await expect(
      withSpan('boom', STORED, {}, async () => {
        throw new TypeError('x');
      }),
    ).rejects.toThrow('x');
    const [span] = exporter.getFinishedSpans();
    expect(span.status).toEqual({ code: 2, message: 'TypeError' });
  });
});

describe('resolveTraceparent', () => {
  const valid = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

  it('keeps a well-formed incoming header when no span is active', () => {
    expect(resolveTraceparent(valid)).toBe(valid);
  });

  it('drops anything that is not W3C Trace Context', () => {
    expect(resolveTraceparent('garbage')).toBeUndefined();
    expect(resolveTraceparent(`${valid}\nX-Evil: 1`)).toBeUndefined();
    expect(resolveTraceparent(undefined)).toBeUndefined();
  });
});

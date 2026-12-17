import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { MessageHandler } from '../../src/consumer/message-handler';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN = '00f067aa0ba902b7';

describe('MessageHandler tracing (ADR 0008)', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  const handler = (headers: Record<string, string>) => ({
    run: () =>
      new MessageHandler(
        {
          process: async () => ({
            outcome: 'applied' as const,
            type: 'TransferCompleted',
            live: [
              { userId: 'u', message: { type: 'balance.changed' } as never },
            ],
          }),
        },
        { send: async () => undefined },
        { publish: async () => undefined },
        () => false,
        { maxDelayMs: 10 },
      ).handle({
        topic: 'payments.events.v1',
        partition: 0,
        offset: '1',
        key: 'k',
        value: Buffer.from('{}'),
        headers,
      }),
  });

  beforeAll(() => {
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable(),
    );
    trace.setGlobalTracerProvider(provider);
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  });
  afterAll(async () => {
    context.disable();
    trace.disable();
    propagation.disable();
    await provider.shutdown();
  });
  beforeEach(() => exporter.reset());

  it('continues the producer trace: consume span is a child of the message traceparent, live push a child of it', async () => {
    await handler({ traceparent: `00-${TRACE_ID}-${PARENT_SPAN}-01` }).run();
    const spans = exporter.getFinishedSpans();
    const consume = spans.find((s) => s.name === 'consume payments.events.v1');
    const live = spans.find((s) => s.name === 'live.publish');
    expect(consume?.spanContext().traceId).toBe(TRACE_ID);
    expect(consume?.parentSpanContext?.spanId).toBe(PARENT_SPAN);
    expect(live?.parentSpanContext?.spanId).toBe(consume?.spanContext().spanId);
    expect(consume?.attributes['messaging.destination.name']).toBe(
      'payments.events.v1',
    );
  });

  it('ignores a malformed traceparent header (starts a fresh trace, no crash)', async () => {
    await handler({ traceparent: 'garbage' }).run();
    const consume = exporter
      .getFinishedSpans()
      .find((s) => s.name.startsWith('consume'));
    expect(consume?.spanContext().traceId).not.toBe(TRACE_ID);
    expect(consume?.parentSpanContext).toBeUndefined();
  });
});

import { parseTraces } from '../../src/admin/jaeger-model';
import { percentile, sagaTimings } from '../../src/admin/saga-timings';
import { summarize, summarizeAll } from '../../src/admin/trace-summary';
import { jaegerBody } from '../support/jaeger-fixture';

describe('trace summaries', () => {
  it('derive root, duration, services and error flag; nothing else survives', () => {
    const [trace] = parseTraces(jaegerBody({ withError: true }));
    const s = summarize(trace);
    expect(s).toEqual({
      traceId: 'abc123',
      rootOperation: 'POST',
      rootService: 'bff',
      startTime: new Date(1_800_000_000_000).toISOString(),
      durationMs: 100,
      spanCount: 3,
      services: ['bff', 'payments-service'],
      hasError: true,
    });
    const json = JSON.stringify(s);
    for (const secret of [
      'secret=1',
      'user-123',
      'internal-host',
      'http.url',
    ]) {
      expect(json).not.toContain(secret);
    }
  });

  it('sorts newest first', () => {
    const a = parseTraces(jaegerBody())[0];
    const b = {
      ...a,
      traceID: 'def',
      spans: a.spans.map((x) => ({ ...x, startTime: x.startTime + 5_000_000 })),
    };
    expect(summarizeAll([a, b]).map((t) => t.traceId)).toEqual([
      'def',
      'abc123',
    ]);
  });
});

describe('parseTraces', () => {
  it.each([
    [null],
    [{}],
    [{ data: 'x' }],
    [{ data: [null, 1, { traceID: 5 }] }],
    [{ data: [{ traceID: 'zz!', spans: [] }] }],
  ])('ignores malformed input %j', (body) => {
    expect(parseTraces(body)).toEqual([]);
  });

  it('skips malformed spans but keeps good ones', () => {
    const body = jaegerBody();
    (body.data[0].spans as unknown[]).push({ spanID: 1 }, null);
    expect(parseTraces(body)[0].spans).toHaveLength(3);
  });
});

describe('sagaTimings', () => {
  it('groups saga.* spans of payments-service per step with percentiles', () => {
    const steps = sagaTimings(
      parseTraces(jaegerBody({ sagaMs: [20, 40], withError: true })),
    );
    expect(steps).toEqual([
      {
        step: 'CAPTURING',
        count: 1,
        errorCount: 1,
        avgMs: 40,
        p50Ms: 40,
        p95Ms: 40,
        maxMs: 40,
      },
      {
        step: 'HOLDING',
        count: 1,
        errorCount: 0,
        avgMs: 20,
        p50Ms: 20,
        p95Ms: 20,
        maxMs: 20,
      },
    ]);
  });

  it('ignores saga-looking spans of other services and non-saga spans', () => {
    const body = jaegerBody();
    body.data[0].spans[1].processID = 'p1'; // bff, not payments
    expect(sagaTimings(parseTraces(body)).map((s) => s.step)).toEqual([
      'CAPTURING',
    ]);
  });

  it('is empty without traces', () => {
    expect(sagaTimings([])).toEqual([]);
  });

  it('nearest-rank percentiles', () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(v, 50)).toBe(50);
    expect(percentile(v, 95)).toBe(95);
    expect(percentile(v, 100)).toBe(100);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 95)).toBe(0);
  });
});

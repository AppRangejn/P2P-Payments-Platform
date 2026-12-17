/** A Jaeger `/api/traces` answer: a BFF request that drove a transfer saga. */
export function jaegerBody(
  opts: { sagaMs?: number[]; withError?: boolean } = {},
) {
  const sagaMs = opts.sagaMs ?? [20, 40];
  const t0 = 1_800_000_000_000_000; // µs
  const spans = [
    {
      traceID: 'abc123',
      spanID: 'root',
      operationName: 'POST',
      references: [],
      startTime: t0,
      duration: 100_000,
      processID: 'p1',
      // Tags that must never reach the browser.
      tags: [
        { key: 'http.url', value: 'http://bff/transfers?secret=1' },
        { key: 'enduser.id', value: 'user-123' },
      ],
    },
    ...sagaMs.map((ms, i) => ({
      traceID: 'abc123',
      spanID: `saga${i}`,
      operationName: i === 0 ? 'saga.HOLDING' : 'saga.CAPTURING',
      references: [{ refType: 'CHILD_OF', traceID: 'abc123', spanID: 'root' }],
      startTime: t0 + 1000 * (i + 1),
      duration: ms * 1000,
      processID: 'p2',
      tags:
        opts.withError && i === 1
          ? [{ key: 'otel.status_code', value: 'ERROR' }]
          : [],
    })),
  ];
  return {
    data: [
      {
        traceID: 'abc123',
        spans,
        processes: {
          p1: {
            serviceName: 'bff',
            tags: [{ key: 'host.name', value: 'internal-host' }],
          },
          p2: { serviceName: 'payments-service', tags: [] },
        },
      },
    ],
  };
}

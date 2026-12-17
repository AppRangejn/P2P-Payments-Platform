import { JaegerTrace } from './jaeger-model';

export interface StepTiming {
  step: string;
  count: number;
  errorCount: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

const SAGA_PREFIX = 'saga.';

/**
 * Steps of the transfer saga that payments traces as `saga.<STATE>`; keep equal
 * to TRANSFER_STATES in payments-service/src/saga/transfer-state.ts. Jaeger is
 * queried once per operation: payments' background worker also emits many
 * unrelated traces (polling queries), which would crowd the saga ones out of a
 * plain "latest N traces of the service" query.
 */
export const SAGA_OPERATIONS = [
  'saga.CREATED',
  'saga.RISK_CHECKED',
  'saga.RESOLVED',
  'saga.HOLDING',
  'saga.HELD',
  'saga.CAPTURING',
  'saga.COMPENSATING',
] as const;

/** Same trace found through several operations: keep one copy. */
export function dedupeTraces(traces: JaegerTrace[]): JaegerTrace[] {
  return [...new Map(traces.map((t) => [t.traceID, t])).values()];
}
const SAGA_SERVICE = 'payments-service';

/** Nearest-rank percentile of an ascending list (documented, deterministic). */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Duration of every saga step from the spans payments-service emits
 * (`saga.<STATE>`, ADR 0008), grouped by step. A step that ran several times
 * (retries) counts each attempt. Computed here from a bounded set of traces,
 * not stored: it is a view of the tracing data, not a second source of truth.
 */
export function sagaTimings(traces: JaegerTrace[]): StepTiming[] {
  const byStep = new Map<string, { ms: number[]; errors: number }>();
  for (const trace of traces) {
    for (const s of trace.spans) {
      if (!s.operationName.startsWith(SAGA_PREFIX)) continue;
      if (trace.services.get(s.processID) !== SAGA_SERVICE) continue;
      const step = s.operationName.slice(SAGA_PREFIX.length);
      const entry = byStep.get(step) ?? { ms: [], errors: 0 };
      entry.ms.push(s.duration / 1000);
      if (s.isError) entry.errors += 1;
      byStep.set(step, entry);
    }
  }
  return [...byStep.entries()]
    .map(([step, { ms, errors }]) => {
      const sorted = [...ms].sort((a, b) => a - b);
      return {
        step,
        count: sorted.length,
        errorCount: errors,
        avgMs: round2(sorted.reduce((a, b) => a + b, 0) / sorted.length),
        p50Ms: round2(percentile(sorted, 50)),
        p95Ms: round2(percentile(sorted, 95)),
        maxMs: round2(sorted[sorted.length - 1]),
      };
    })
    .sort((a, b) => a.step.localeCompare(b.step));
}

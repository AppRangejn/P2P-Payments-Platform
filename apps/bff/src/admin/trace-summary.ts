import { JaegerTrace } from './jaeger-model';

export interface TraceSummary {
  traceId: string;
  rootOperation: string;
  rootService: string;
  /** ISO 8601 */
  startTime: string;
  durationMs: number;
  spanCount: number;
  services: string[];
  hasError: boolean;
}

/**
 * One row per trace for the dashboard list. Only these derived fields leave
 * the BFF: raw spans, tags and logs can carry ids, URLs and SQL operation
 * names, and the dashboard does not need them.
 */
export function summarize(trace: JaegerTrace): TraceSummary {
  const byId = new Set(trace.spans.map((s) => s.spanID));
  // The root is the span whose parent is not in the trace (earliest wins).
  const roots = trace.spans.filter(
    (s) =>
      !s.references.some((r) => r.refType === 'CHILD_OF' && byId.has(r.spanID)),
  );
  const earliest = (list: typeof trace.spans) =>
    list.reduce((a, b) => (b.startTime < a.startTime ? b : a));
  const root = earliest(roots.length > 0 ? roots : trace.spans);
  const start = Math.min(...trace.spans.map((s) => s.startTime));
  const end = Math.max(...trace.spans.map((s) => s.startTime + s.duration));
  const services = [
    ...new Set(
      trace.spans.map((s) => trace.services.get(s.processID) ?? 'unknown'),
    ),
  ].sort();
  return {
    traceId: trace.traceID,
    rootOperation: root.operationName,
    rootService: trace.services.get(root.processID) ?? 'unknown',
    startTime: new Date(start / 1000).toISOString(),
    durationMs: Math.round(((end - start) / 1000) * 100) / 100,
    spanCount: trace.spans.length,
    services,
    hasError: trace.spans.some((s) => s.isError),
  };
}

/** Newest first. */
export function summarizeAll(traces: JaegerTrace[]): TraceSummary[] {
  return traces
    .map(summarize)
    .sort((a, b) => b.startTime.localeCompare(a.startTime));
}

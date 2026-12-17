/**
 * The slice of Jaeger's query-API JSON this service reads. Everything is
 * treated as untrusted shape: the parsers below check types and never copy
 * unknown fields onward.
 */
export interface JaegerSpan {
  spanID: string;
  operationName: string;
  /** Microseconds since the epoch. */
  startTime: number;
  /** Microseconds. */
  duration: number;
  processID: string;
  references: { refType: string; spanID: string }[];
  isError: boolean;
}

export interface JaegerTrace {
  traceID: string;
  spans: JaegerSpan[];
  /** processID -> service name */
  services: ReadonlyMap<string, string>;
}

const HEX = /^[0-9a-f]{1,64}$/i;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null;

function span(raw: unknown): JaegerSpan | undefined {
  if (!isObject(raw)) return undefined;
  const { spanID, operationName, startTime, duration, processID } = raw;
  if (
    typeof spanID !== 'string' ||
    typeof operationName !== 'string' ||
    typeof startTime !== 'number' ||
    typeof duration !== 'number' ||
    typeof processID !== 'string'
  ) {
    return undefined;
  }
  const tags = Array.isArray(raw.tags) ? raw.tags : [];
  const isError = tags.some(
    (t) =>
      isObject(t) &&
      ((t.key === 'error' && (t.value === true || t.value === 'true')) ||
        (t.key === 'otel.status_code' && t.value === 'ERROR')),
  );
  const references = (Array.isArray(raw.references) ? raw.references : [])
    .filter(isObject)
    .map((r) => ({ refType: String(r.refType), spanID: String(r.spanID) }));
  return {
    spanID,
    operationName: operationName.slice(0, 200),
    startTime,
    duration: Math.max(0, duration),
    processID,
    references,
    isError,
  };
}

/** Parses `{data: [...]}`; malformed traces and spans are skipped, not trusted. */
export function parseTraces(body: unknown): JaegerTrace[] {
  if (!isObject(body) || !Array.isArray(body.data)) return [];
  const out: JaegerTrace[] = [];
  for (const raw of body.data) {
    if (!isObject(raw) || typeof raw.traceID !== 'string') continue;
    if (!HEX.test(raw.traceID) || !Array.isArray(raw.spans)) continue;
    const services = new Map<string, string>();
    if (isObject(raw.processes)) {
      for (const [id, p] of Object.entries(raw.processes)) {
        if (isObject(p) && typeof p.serviceName === 'string') {
          services.set(id, p.serviceName.slice(0, 100));
        }
      }
    }
    const spans = raw.spans.map(span).filter((s): s is JaegerSpan => !!s);
    if (spans.length > 0) out.push({ traceID: raw.traceID, spans, services });
  }
  return out;
}

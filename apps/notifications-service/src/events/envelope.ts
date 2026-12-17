/**
 * Wire format of domain events (ADR 0001 envelope, written by the producers'
 * outbox relays). Everything read from the broker is untrusted input: it is
 * validated here before any other code looks at it.
 */
export interface EventEnvelope {
  eventId: string;
  type: string;
  schemaVersion: number;
  /** Same as the Kafka key; per-entity ordering. */
  aggregateId: string;
  occurredAt: string;
  payload: Record<string, unknown>;
}

/**
 * The message can never be processed, however often it is retried (malformed
 * JSON, wrong field type, unsupported schema version). It goes to the DLQ so
 * one poison message cannot block its partition.
 */
/** Parseable AND inside a sane window (Postgres timestamptz rejects absurd years). */
function plausibleTime(v: string): boolean {
  const t = Date.parse(v);
  return (
    !Number.isNaN(t) && t >= Date.UTC(2000, 0, 1) && t < Date.UTC(2100, 0, 1)
  );
}

export class PermanentError extends Error {
  constructor(
    message: string,
    /** Short machine-readable reason stored with the DLQ record. */
    readonly reason: string,
  ) {
    super(message);
    this.name = 'PermanentError';
  }
}

/** Producers send small JSON; anything bigger is not one of ours. */
export const MAX_MESSAGE_BYTES = 64 * 1024;

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TYPE_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseEnvelope(raw: Buffer | string | null): EventEnvelope {
  if (raw === null) throw new PermanentError('empty message', 'empty');
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) {
    throw new PermanentError('message too large', 'too_large');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new PermanentError('invalid JSON', 'invalid_json');
  }
  if (!isRecord(json))
    throw new PermanentError('not an object', 'invalid_envelope');
  const { eventId, type, schemaVersion, aggregateId, occurredAt, payload } =
    json;
  if (
    typeof eventId !== 'string' ||
    !UUID_RE.test(eventId) ||
    typeof type !== 'string' ||
    !TYPE_RE.test(type) ||
    typeof schemaVersion !== 'number' ||
    !Number.isInteger(schemaVersion) ||
    schemaVersion < 1 ||
    typeof aggregateId !== 'string' ||
    aggregateId.length === 0 ||
    aggregateId.length > 200 ||
    typeof occurredAt !== 'string' ||
    !plausibleTime(occurredAt) ||
    !isRecord(payload)
  ) {
    throw new PermanentError('invalid envelope fields', 'invalid_envelope');
  }
  return {
    eventId: eventId.toLowerCase(),
    type,
    schemaVersion,
    aggregateId,
    occurredAt: new Date(occurredAt).toISOString(),
    payload,
  };
}

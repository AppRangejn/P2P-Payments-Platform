/**
 * Wire format of outbox messages (ADR 0001 envelope). Pure functions, so the
 * mapping is unit-tested without a database or a broker.
 */

/** One `outbox` table row as the relay reads it. */
export interface OutboxRow {
  /** bigserial arrives from `pg` as a string. */
  id: string;
  eventId: string;
  topic: string;
  messageKey: string;
  type: string;
  schemaVersion: number;
  payload: unknown;
  /** Extra Kafka headers stored with the row, e.g. W3C `traceparent`. */
  headers: Record<string, unknown>;
  createdAt: Date;
}

/** Message value: what consumers parse and validate (it is untrusted input for them). */
export interface EventEnvelope {
  eventId: string;
  type: string;
  schemaVersion: number;
  /** Same as the Kafka key; consumers use it for per-entity ordering. */
  aggregateId: string;
  /** Commit-side timestamp of the business transaction (outbox insert time). */
  occurredAt: string;
  payload: unknown;
}

/** A message ready for the broker client. */
export interface OutboundMessage {
  topic: string;
  key: string;
  value: string;
  headers: Record<string, string>;
}

export function toEnvelope(row: OutboxRow): EventEnvelope {
  return {
    eventId: row.eventId,
    type: row.type,
    schemaVersion: row.schemaVersion,
    aggregateId: row.messageKey,
    occurredAt: row.createdAt.toISOString(),
    payload: row.payload,
  };
}

export function toOutboundMessage(row: OutboxRow): OutboundMessage {
  const stored: Record<string, string> = {};
  for (const [name, value] of Object.entries(row.headers ?? {})) {
    // Kafka headers are strings; anything else is a bug in the writer, not
    // something to silently stringify into a wrong trace context.
    if (typeof value === 'string') stored[name] = value;
  }
  return {
    topic: row.topic,
    key: row.messageKey,
    value: JSON.stringify(toEnvelope(row)),
    headers: {
      ...stored,
      // Set last: stored headers must not override the routing metadata.
      'event-id': row.eventId,
      'event-type': row.type,
      'schema-version': String(row.schemaVersion),
    },
  };
}

/**
 * Delay before the next relay pass. Healthy: the poll interval. After
 * consecutive failures: exponential backoff capped at `maxMs`, with up to 20%
 * jitter so replicas do not retry in lockstep against a recovering broker.
 */
export function nextDelayMs(
  intervalMs: number,
  failures: number,
  random: () => number = Math.random,
  maxMs = 30_000,
): number {
  if (failures <= 0) return intervalMs;
  const backoff = Math.min(maxMs, intervalMs * 2 ** Math.min(failures, 16));
  return Math.round(backoff * (1 + 0.2 * random()));
}

import { randomUUID } from 'crypto';

/** The one Kafka topic every payments event leaves on (ADR 0001). */
export const EVENTS_TOPIC = 'payments.events.v1';

/** Minimal handle on a transaction (TypeORM EntityManager or QueryRunner). */
export interface OutboxTx {
  query: (sql: string, params: unknown[]) => Promise<unknown>;
}

export interface OutboxEvent {
  type: string;
  /** Kafka message key: the aggregate id, so one aggregate stays ordered. */
  key: string;
  /** Ids and amounts only: no emails or other PII on the bus. */
  payload: Record<string, unknown>;
  /** correlation-id / traceparent; empty when the writer has no request. */
  headers?: Record<string, string>;
}

/**
 * Writes one row to the transactional outbox, inside the caller's business
 * transaction (ADR 0001): the event exists if and only if the state change
 * committed. The single place that knows the outbox columns, so a schema or
 * header-policy change cannot be missed in one of several hand-written copies.
 */
export async function writeOutbox(
  tx: OutboxTx,
  event: OutboxEvent,
): Promise<void> {
  await tx.query(
    `INSERT INTO outbox
       (event_id, topic, message_key, type, schema_version, payload, headers)
     VALUES ($1, $2, $3, $4, 1, $5::jsonb, $6::jsonb)`,
    [
      randomUUID(),
      EVENTS_TOPIC,
      event.key,
      event.type,
      JSON.stringify(event.payload),
      JSON.stringify(event.headers ?? {}),
    ],
  );
}

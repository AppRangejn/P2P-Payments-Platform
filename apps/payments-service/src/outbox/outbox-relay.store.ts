import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { OutboxRow } from './outbox-envelope';

/**
 * Advisory-lock key of the relay. Distinct from the migration lock
 * (src/database/migrate.ts, 727001); `pg_try_advisory_xact_lock` is scoped
 * to the transaction, so a crashed relay releases it with its connection.
 */
export const OUTBOX_RELAY_LOCK_KEY = 727002;

export interface RelayBatchResult {
  /** False: another instance holds the relay lock; nothing was done. */
  lockHeld: boolean;
  published: number;
}

interface RawOutboxRow {
  id: string;
  event_id: string;
  topic: string;
  message_key: string;
  type: string;
  schema_version: number;
  payload: unknown;
  headers: Record<string, unknown>;
  created_at: Date;
}

/**
 * SQL side of the outbox relay.
 *
 * One batch = one transaction: take the relay lock, read the oldest
 * unpublished rows, publish them (awaited, acked), mark them published,
 * commit. A failure anywhere before the commit rolls back, so the rows stay
 * unpublished and are sent again: delivery is at-least-once. The one window
 * for a duplicate is "broker acked, commit lost" (crash, connection drop);
 * consumers dedupe by `eventId` (ADR 0001).
 *
 * Why a single active relay (advisory lock) and not `FOR UPDATE SKIP LOCKED`:
 * with competing relays, relay A may hold rows 1..100 while B publishes 101..200;
 * if A is slow, a later update of an account reaches Kafka before an earlier
 * one. One relay at a time keeps the global id order, which per account equals
 * the commit order (the outbox insert happens under the account's row lock in
 * the same transaction as the event, so ids of one key are assigned and
 * committed in order). Cross-key order is not promised. Throughput is bounded
 * by one batch per round trip, which is ample for this system; the lock key
 * could be sharded by topic/key hash if that ever changes.
 */
@Injectable()
export class OutboxRelayStore {
  constructor(private readonly dataSource: DataSource) {}

  async relayBatch(
    limit: number,
    send: (rows: OutboxRow[]) => Promise<void>,
  ): Promise<RelayBatchResult> {
    return this.dataSource.transaction(async (m) => {
      // The broker send happens while this transaction is open. Postgres
      // does not time out an idle transaction by itself, so a hung send would
      // pin the connection and the relay lock: cap it (a generous 60 s).
      await m.query("SET LOCAL idle_in_transaction_session_timeout = '60s'");
      const [{ locked }] = (await m.query(
        'SELECT pg_try_advisory_xact_lock($1) AS locked',
        [OUTBOX_RELAY_LOCK_KEY],
      )) as Array<{ locked: boolean }>;
      if (!locked) return { lockHeld: false, published: 0 };

      const raw = (await m.query(
        `SELECT "id", "event_id", "topic", "message_key", "type",
                "schema_version", "payload", "headers", "created_at"
           FROM "outbox"
          WHERE "published_at" IS NULL
          ORDER BY "id"
          LIMIT $1`,
        [limit],
      )) as RawOutboxRow[];
      if (raw.length === 0) return { lockHeld: true, published: 0 };

      const rows: OutboxRow[] = raw.map((r) => ({
        id: r.id,
        eventId: r.event_id,
        topic: r.topic,
        messageKey: r.message_key,
        type: r.type,
        schemaVersion: r.schema_version,
        payload: r.payload,
        headers: r.headers,
        createdAt: r.created_at,
      }));

      // Throws (and rolls the transaction back) unless the broker acked all.
      await send(rows);

      await m.query(
        `UPDATE "outbox" SET "published_at" = now()
          WHERE "id" = ANY($1::bigint[])`,
        [rows.map((r) => r.id)],
      );
      return { lockHeld: true, published: rows.length };
    });
  }
}

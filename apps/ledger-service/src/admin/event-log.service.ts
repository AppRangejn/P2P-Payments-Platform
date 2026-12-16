import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { upcast } from '../ledger/domain';

export const DEFAULT_EVENT_LOG_LIMIT = 50;

export interface EventLogEntry {
  eventId: string;
  /** Position in this wallet's stream, 1-based; the chronological order. */
  streamVersion: number;
  /** Position in the global log (ties events of different wallets together). */
  globalPosition: string;
  type: string;
  /** Version the event was stored with; `payload` is shown in the current one. */
  storedSchemaVersion: number;
  occurredAt: string;
  payload: unknown;
  metadata: unknown;
  /** Set when the event could not be upcast; `payload` is then the raw stored one. */
  upcastError?: string;
}

export interface EventLogPage {
  accountId: string;
  kind: string;
  currency: string;
  ownerId: string | null;
  events: EventLogEntry[];
  /** Pass as `after` to get the next page; null when this was the last one. */
  nextAfter: number | null;
}

/**
 * Admin view of one wallet's event stream (spec §4.2 Admin), oldest first.
 * Read-only; the stream is the audit trail, so nothing is filtered out except
 * what the reader cannot interpret, which is flagged instead of hidden.
 * Keyset pagination on the unique (stream_id, stream_version) index: no OFFSET
 * scans, and stable while new events are appended.
 */
@Injectable()
export class EventLogService {
  constructor(private readonly dataSource: DataSource) {}

  async read(
    accountId: string,
    after = 0,
    limit = DEFAULT_EVENT_LOG_LIMIT,
  ): Promise<EventLogPage> {
    const [account]: Array<{
      account_id: string;
      kind: string;
      currency: string;
      owner_id: string | null;
    }> = await this.dataSource.query(
      `SELECT "account_id", "kind", "currency", "owner_id"
       FROM "account_balances" WHERE "account_id" = $1`,
      [accountId],
    );
    if (!account) throw new NotFoundException('Wallet not found');

    // One extra row tells whether another page exists without a COUNT.
    const rows: Array<{
      event_id: string;
      stream_version: string;
      global_position: string;
      type: string;
      schema_version: number;
      occurred_at: Date;
      payload: unknown;
      metadata: unknown;
    }> = await this.dataSource.query(
      `SELECT "event_id", "stream_version"::text AS "stream_version",
              "global_position"::text AS "global_position", "type",
              "schema_version", "occurred_at", "payload", "metadata"
       FROM "events"
       WHERE "stream_id" = $1 AND "stream_version" > $2
       ORDER BY "stream_version" LIMIT $3`,
      [accountId, after, limit + 1],
    );
    const page = rows.slice(0, limit);
    const events = page.map((row): EventLogEntry => {
      const entry: EventLogEntry = {
        eventId: row.event_id,
        streamVersion: Number(row.stream_version),
        globalPosition: row.global_position,
        type: row.type,
        storedSchemaVersion: row.schema_version,
        occurredAt: row.occurred_at.toISOString(),
        payload: row.payload,
        metadata: row.metadata,
      };
      try {
        entry.payload = upcast({
          type: row.type,
          schemaVersion: row.schema_version,
          payload: row.payload,
        }).payload;
      } catch (err) {
        entry.upcastError = err instanceof Error ? err.message : 'unknown';
      }
      return entry;
    });
    return {
      accountId: account.account_id,
      kind: account.kind,
      currency: account.currency,
      ownerId: account.owner_id,
      events,
      nextAfter:
        rows.length > limit ? events[events.length - 1].streamVersion : null,
    };
  }
}

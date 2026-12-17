import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { EventEnvelope } from '../events/envelope';
import { NewActivityItem } from '../events/event-mapper';
import {
  ACTIVITY_TYPES,
  ActivityItemView,
  ActivityType,
} from '../events/live-message';

interface ActivityRow {
  id: string;
  type: ActivityType;
  transfer_id: string | null;
  bill_id: string | null;
  payload: Record<string, unknown>;
  occurred_at: Date;
}

function toView(r: ActivityRow): ActivityItemView {
  return {
    id: r.id,
    type: r.type,
    transferId: r.transfer_id,
    billId: r.bill_id,
    payload: r.payload,
    occurredAt: r.occurred_at.toISOString(),
  };
}

export interface FeedQuery {
  userId: string;
  type?: ActivityType;
  /** Newest-first paging: rows with id < before. */
  before?: string;
  /** Catch-up: rows with id > after, oldest first. */
  after?: string;
  limit: number;
}

/** Result of applying one event: stored rows, or "seen before". */
export type ApplyResult =
  | { duplicate: true }
  | {
      duplicate: false;
      items: Array<{ userId: string; item: ActivityItemView }>;
    };

@Injectable()
export class ActivityRepository {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /**
   * Exactly-once effect of one event (invariant 6): the event id is claimed
   * and the feed rows are written in ONE transaction. `ON CONFLICT DO NOTHING`
   * (not check-then-insert) makes parallel duplicates queue on the primary
   * key: the loser sees no row once the winner commits and reports a
   * duplicate. A crash before COMMIT leaves neither the id nor the rows, so
   * the redelivered event is processed from scratch.
   */
  async applyEvent(
    topic: string,
    env: EventEnvelope,
    rows: NewActivityItem[],
  ): Promise<ApplyResult> {
    return this.dataSource.transaction(async (tx) => {
      const claimed: unknown[] = await tx.query(
        `INSERT INTO processed_events (event_id, topic)
         VALUES ($1, $2)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [env.eventId, topic],
      );
      if (claimed.length === 0) return { duplicate: true } as const;
      const items: Array<{ userId: string; item: ActivityItemView }> = [];
      for (const row of rows) {
        const inserted: ActivityRow[] = await tx.query(
          `INSERT INTO activity_items
             (user_id, type, transfer_id, bill_id, event_id, payload, occurred_at)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
           ON CONFLICT (event_id, user_id) DO NOTHING
           RETURNING id, type, transfer_id, bill_id, payload, occurred_at`,
          [
            row.userId,
            row.type,
            row.transferId ?? null,
            row.billId ?? null,
            env.eventId,
            JSON.stringify(row.payload),
            env.occurredAt,
          ],
        );
        if (inserted[0])
          items.push({ userId: row.userId, item: toView(inserted[0]) });
      }
      return { duplicate: false, items } as const;
    });
  }

  /** A user's feed. The user id always comes from the verified token. */
  async list(q: FeedQuery): Promise<ActivityItemView[]> {
    const params: unknown[] = [q.userId];
    const where = ['user_id = $1'];
    if (q.type !== undefined) {
      params.push(q.type);
      where.push(`type = $${params.length}`);
    }
    if (q.before !== undefined) {
      params.push(q.before);
      where.push(`id < $${params.length}::bigint`);
    }
    if (q.after !== undefined) {
      params.push(q.after);
      where.push(`id > $${params.length}::bigint`);
    }
    params.push(q.limit);
    // Direction is chosen from a fixed pair, never from user input.
    const order = q.after !== undefined ? 'ASC' : 'DESC';
    const rows: ActivityRow[] = await this.dataSource.query(
      `SELECT id, type, transfer_id, bill_id, payload, occurred_at
         FROM activity_items
        WHERE ${where.join(' AND ')}
        ORDER BY id ${order}
        LIMIT $${params.length}`,
      params,
    );
    return rows.map(toView);
  }

  /** Highest feed id of the user ("0" when empty): the reconnect cursor. */
  async lastId(userId: string): Promise<string> {
    const rows: Array<{ id: string | null }> = await this.dataSource.query(
      `SELECT max(id) AS id FROM activity_items WHERE user_id = $1`,
      [userId],
    );
    return rows[0]?.id ?? '0';
  }
}

export function isActivityType(v: unknown): v is ActivityType {
  return (
    typeof v === 'string' && (ACTIVITY_TYPES as readonly string[]).includes(v)
  );
}

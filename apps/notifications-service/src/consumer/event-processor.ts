import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ActivityRepository } from '../activity/activity.repository';
import { PermanentError, parseEnvelope } from '../events/envelope';
import { TopicRoles, mapEvent } from '../events/event-mapper';
import { Targeted } from '../events/live-message';

export interface Processed {
  /**
   * applied: effect committed (or live-only, no state to commit);
   * duplicate: the event id was seen before, nothing was done;
   * ignored: a type this service does not handle.
   */
  outcome: 'applied' | 'duplicate' | 'ignored';
  /** Bounded label for metrics (never the raw, producer-controlled string). */
  type: string;
  /** Live messages to push AFTER the database commit. */
  live: Targeted[];
}

const KNOWN_TYPES = new Set([
  'TransferCreated',
  'TransferStatusChanged',
  'TransferCompleted',
  'TransferFailed',
  'BalanceChanged',
  'SplitBillCreated',
  'SplitSharePaid',
  'SplitBillSettled',
  'SplitShareOverdue',
]);

export function metricType(type: string): string {
  return KNOWN_TYPES.has(type) ? type : 'other';
}

/**
 * Postgres rejected the DATA itself: class 22 (data exception) or class 23
 * (integrity violation: not-null, foreign key, check). Retrying can never
 * succeed, unlike connection/serialization errors. 23505 (unique violation)
 * is NOT permanent: every insert here uses ON CONFLICT, so one can only come
 * from a concurrent duplicate that the next attempt resolves as "duplicate".
 */
export function isDataRejection(err: unknown): boolean {
  const code =
    (err as { driverError?: { code?: unknown }; code?: unknown })?.driverError
      ?.code ?? (err as { code?: unknown })?.code;
  return (
    typeof code === 'string' &&
    (code.startsWith('22') || (code.startsWith('23') && code !== '23505'))
  );
}

/**
 * One event -> its effect. Throws PermanentError for a message that can never
 * succeed (the caller sends it to the DLQ); any other error is transient
 * (database down, timeout) and the caller retries the SAME message.
 */
@Injectable()
export class EventProcessor {
  private readonly roles: TopicRoles;

  constructor(
    private readonly repo: ActivityRepository,
    config: ConfigService,
  ) {
    this.roles = {
      payments: String(
        config.get('KAFKA_PAYMENTS_TOPIC') ?? 'payments.events.v1',
      ),
      ledger: String(config.get('KAFKA_LEDGER_TOPIC') ?? 'ledger.events.v1'),
    };
  }

  async process(
    topic: string,
    value: Buffer | string | null,
  ): Promise<Processed> {
    const env = parseEnvelope(value);
    const type = metricType(env.type);
    const mapped = mapEvent(this.roles, topic, env);
    if (mapped.kind === 'ignored')
      return { outcome: 'ignored', type, live: [] };
    if (mapped.kind === 'live')
      return { outcome: 'applied', type, live: mapped.live };

    let result;
    try {
      result = await this.repo.applyEvent(topic, env, mapped.rows);
    } catch (err) {
      if (isDataRejection(err))
        throw new PermanentError(
          'database rejected the event data',
          'db_rejected',
        );
      throw err;
    }
    // A duplicate is not pushed again: the first delivery already did (or the
    // client catches up from the feed); re-pushing would only add noise.
    if (result.duplicate) return { outcome: 'duplicate', type, live: [] };
    return {
      outcome: 'applied',
      type,
      live: [
        ...mapped.live,
        ...result.items.map(({ userId, item }) => ({
          userId,
          message: { type: 'activity' as const, item },
        })),
      ],
    };
  }
}

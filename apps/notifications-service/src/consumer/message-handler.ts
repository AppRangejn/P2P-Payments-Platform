import { Logger } from '@nestjs/common';
import { PermanentError } from '../events/envelope';
import { Targeted } from '../events/live-message';
import { eventsConsumed } from '../observability/metrics';
import { withSpan } from '../observability/trace-context';
import { Processed } from './event-processor';

/** One Kafka message as the handler needs it (decoupled from the client lib). */
export interface Delivery {
  topic: string;
  partition: number;
  offset: string;
  key: string | null;
  value: Buffer | null;
  headers: Record<string, string>;
}

export interface MessageProcessor {
  process(topic: string, value: Buffer | null): Promise<Processed>;
}

export interface DlqSink {
  send(delivery: Delivery, reason: string, detail: string): Promise<void>;
}

export interface LiveSink {
  publish(items: Targeted[]): Promise<void>;
}

export interface HandlerOptions {
  /** Cap of the backoff between retries. */
  maxDelayMs: number;
  /** Max wait for the live publish: it must never hold a partition back. */
  publishTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const TRACEPARENT = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;
const BASE_DELAY_MS = 200;

/** Exponential backoff with full jitter, capped (never skips the message). */
export function retryDelayMs(
  attempt: number,
  maxMs: number,
  random: () => number,
): number {
  const ceiling = Math.min(maxMs, BASE_DELAY_MS * 2 ** Math.min(attempt, 20));
  return Math.floor(random() * ceiling) + 1;
}

/**
 * Per-message policy (ADR 0009), independent of the Kafka client:
 *
 *  - success / duplicate / ignored  -> `done`, the caller commits the offset;
 *  - PermanentError                 -> copy to `<topic>.dlq`, then `done`;
 *  - any other error (transient)    -> retry the SAME message with capped
 *    backoff + jitter, forever: skipping it would lose an event, and the
 *    ordering of the partition is kept because nothing else runs meanwhile;
 *  - `stopping()` while retrying    -> `aborted`, the offset is NOT committed
 *    and the message is redelivered after restart (at-least-once).
 *
 * The consumer span continues the trace of the producing request through the
 * `traceparent` header the outbox relay copied onto the message.
 */
export class MessageHandler {
  private readonly logger = new Logger('MessageHandler');
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly publishTimeoutMs: number;

  constructor(
    private readonly processor: MessageProcessor,
    private readonly dlq: DlqSink,
    private readonly live: LiveSink,
    private readonly stopping: () => boolean,
    private readonly options: HandlerOptions,
  ) {
    this.sleep =
      options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = options.random ?? Math.random;
    this.publishTimeoutMs = options.publishTimeoutMs ?? 2000;
  }

  async handle(d: Delivery): Promise<'done' | 'aborted'> {
    // Once stopping, nothing new is processed: committing a later offset would
    // implicitly acknowledge an earlier message that was aborted.
    if (this.stopping()) return 'aborted';
    const traceparent = d.headers.traceparent;
    return withSpan(
      `consume ${d.topic}`,
      traceparent && TRACEPARENT.test(traceparent) ? traceparent : undefined,
      {
        'messaging.system': 'kafka',
        'messaging.destination.name': d.topic,
        'messaging.kafka.partition': d.partition,
        'messaging.kafka.offset': d.offset,
        ...(d.headers['event-id']
          ? { 'event.id': d.headers['event-id'].slice(0, 64) }
          : {}),
      },
      () => this.run(d),
    );
  }

  private async run(d: Delivery): Promise<'done' | 'aborted'> {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.processor.process(d.topic, d.value);
        eventsConsumed.inc({
          topic: d.topic,
          type: result.type,
          outcome: result.outcome,
        });
        await this.pushLive(result.live);
        return 'done';
      } catch (err) {
        if (err instanceof PermanentError) {
          return this.toDlq(d, err);
        }
        eventsConsumed.inc({
          topic: d.topic,
          type: 'unknown',
          outcome: 'retry',
        });
        // Never log the payload: it may carry amounts; ids of the message are enough.
        this.logger.warn(
          `transient failure at ${d.topic}[${d.partition}]@${d.offset} (attempt ${attempt + 1}): ${(err as Error).name}`,
        );
        if (this.stopping()) return 'aborted';
        await this.sleep(
          retryDelayMs(attempt, this.options.maxDelayMs, this.random),
        );
        if (this.stopping()) return 'aborted';
      }
    }
  }

  private async toDlq(
    d: Delivery,
    err: PermanentError,
  ): Promise<'done' | 'aborted'> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.dlq.send(d, err.reason, err.message);
        eventsConsumed.inc({ topic: d.topic, type: 'unknown', outcome: 'dlq' });
        this.logger.error(
          `message ${d.topic}[${d.partition}]@${d.offset} moved to DLQ: ${err.reason}`,
        );
        return 'done';
      } catch {
        // The DLQ itself is unavailable: the poison message must not be lost
        // or skipped, so keep trying (the partition waits, as for any outage).
        if (this.stopping()) return 'aborted';
        await this.sleep(
          retryDelayMs(attempt, this.options.maxDelayMs, this.random),
        );
        if (this.stopping()) return 'aborted';
      }
    }
  }

  /** Best effort and bounded: the feed row is committed, clients can catch up. */
  private async pushLive(items: Targeted[]): Promise<void> {
    if (items.length === 0) return;
    try {
      await withSpan(
        'live.publish',
        undefined,
        { 'live.messages': items.length },
        () =>
          Promise.race([
            this.live.publish(items),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error('publish timeout')),
                this.publishTimeoutMs,
              ).unref(),
            ),
          ]),
      );
    } catch (err) {
      this.logger.warn(
        `live push failed (clients will catch up): ${(err as Error).message}`,
      );
    }
  }
}

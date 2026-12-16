import { Logger } from '@nestjs/common';
import type { Producer } from '@confluentinc/kafka-javascript/types/kafkajs';
import { OutboundMessage } from './outbox-envelope';
import { OutboxPublisher } from './outbox-publisher';

export interface KafkaPublisherOptions {
  brokers: string[];
  clientId: string;
  /** Upper bound for one publish; the DB transaction stays open meanwhile. */
  publishTimeoutMs: number;
}

/**
 * Kafka producer for the outbox relay (ADR 0001): idempotent, acks=all.
 *
 * - The native client is `import()`ed on first use, so processes that never
 *   relay (and every test that does not exercise Kafka) never load librdkafka.
 * - Connects lazily: the service starts and accepts writes while Kafka is
 *   down (that is what the outbox is for); the relay just fails and backs off.
 * - `message.timeout.ms` makes librdkafka itself give up at the deadline, so a
 *   failed publish does not linger in the client queue and get delivered
 *   after the relay already retried it (which would reorder a key).
 */
export class KafkaOutboxPublisher implements OutboxPublisher {
  private readonly logger = new Logger('KafkaOutboxPublisher');
  private producer?: Promise<Producer>;

  constructor(private readonly options: KafkaPublisherOptions) {}

  async publish(messages: OutboundMessage[]): Promise<void> {
    if (messages.length === 0) return;
    // Connecting happens inside the relay's DB transaction, so it is bounded
    // too; the attempt itself keeps going and is reused by the next run.
    const producer = await withTimeout(
      this.connected(),
      this.options.publishTimeoutMs,
      'Kafka connect',
    );
    // Group by topic but keep each topic's messages in the input (id) order.
    const byTopic = new Map<string, OutboundMessage[]>();
    for (const msg of messages) {
      const list = byTopic.get(msg.topic) ?? [];
      list.push(msg);
      byTopic.set(msg.topic, list);
    }
    try {
      // librdkafka enforces message.timeout.ms itself; this is the backstop
      // so a lost delivery report can never pin the relay transaction.
      await withTimeout(
        producer.sendBatch({
          topicMessages: [...byTopic].map(([topic, list]) => ({
            topic,
            messages: list.map((m) => ({
              key: m.key,
              value: m.value,
              headers: m.headers,
            })),
          })),
        }),
        this.options.publishTimeoutMs + 2000,
        'Kafka send',
      );
    } catch (err) {
      // A fatal producer error (e.g. idempotence state lost) never recovers
      // on the same instance, and a send that hung is in an unknown state:
      // rebuild the producer on the next attempt. Messages already queued are
      // flushed by reset() first, so a later resend cannot overtake them.
      if (isFatal(err) || isTimeout(err)) await this.reset();
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.reset();
  }

  private connected(): Promise<Producer> {
    this.producer ??= this.connect().catch((err: unknown) => {
      this.producer = undefined; // retry the connection on the next run
      throw err;
    });
    return this.producer;
  }

  private async connect(): Promise<Producer> {
    const { KafkaJS } = await import('@confluentinc/kafka-javascript');
    const kafka = new KafkaJS.Kafka({
      kafkaJS: {
        brokers: this.options.brokers,
        clientId: this.options.clientId,
        // The relay's own schedule does the retrying (with backoff); keep a
        // single connect attempt short instead of stacking client retries.
        retry: { retries: 1 },
      },
    });
    const producer = kafka.producer({
      kafkaJS: {
        idempotent: true,
        acks: -1,
        // Idempotence keeps order with up to 5 in flight; 1 is simplest to
        // reason about and the relay sends whole batches anyway.
        maxInFlightRequests: 1,
        allowAutoTopicCreation: false,
        retry: { retries: 3 },
      },
      'message.timeout.ms': this.options.publishTimeoutMs,
    });
    try {
      await producer.connect();
    } catch (err) {
      // A failed connect leaves librdkafka's background threads retrying
      // forever (and the process alive): tear the half-open client down.
      await producer.disconnect().catch(() => undefined);
      throw err;
    }
    this.logger.log(`Connected to Kafka (${this.options.brokers.join(',')})`);
    return producer;
  }

  private async reset(): Promise<void> {
    const pending = this.producer;
    this.producer = undefined;
    if (!pending) return;
    try {
      // Bounded: a connect that never succeeds (broker down) must not make
      // shutdown hang.
      await withTimeout(
        pending.then(async (producer) => {
          await producer.flush({ timeout: this.options.publishTimeoutMs });
          await producer.disconnect();
        }),
        this.options.publishTimeoutMs,
        'Kafka close',
      );
    } catch (err) {
      this.logger.warn(`Kafka producer close failed: ${String(err)}`);
    }
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${ms} ms`)),
      ms,
    );
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && /^Kafka send timed out/.test(err.message);
}

function isFatal(err: unknown): boolean {
  const e = err as { isFatal?: boolean; fatal?: boolean } | null;
  return e?.isFatal === true || e?.fatal === true;
}

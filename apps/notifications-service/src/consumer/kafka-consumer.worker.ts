import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Consumer } from '@confluentinc/kafka-javascript/types/kafkajs';
import { LIVE_PUBLISHER, LivePublisher } from '../realtime/fanout';
import { EventProcessor } from './event-processor';
import { KafkaDlqPublisher } from './kafka-dlq.publisher';
import { Delivery, MessageHandler } from './message-handler';

/** Kafka header values arrive as Buffer | string | array; keep the string ones. */
function headerStrings(
  headers: Record<string, unknown> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    const first = Array.isArray(v) ? v[0] : v;
    if (Buffer.isBuffer(first)) out[k] = first.toString('utf8');
    else if (typeof first === 'string') out[k] = first;
  }
  return out;
}

/**
 * Kafka glue (ADR 0009): subscribes, hands each message to `MessageHandler`
 * and commits the offset only after it reports `done` (manual commit =
 * at-least-once; the dedupe table makes the effect exactly-once).
 *
 * Starts in the background: the service accepts HTTP/WebSocket traffic while
 * Kafka is down and connects with capped backoff when it is back.
 */
@Injectable()
export class KafkaConsumerWorker
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger('KafkaConsumerWorker');
  private stopping = false;
  private consumer?: Consumer;
  private dlq?: KafkaDlqPublisher;
  private loop?: Promise<void>;
  /** Bumped on every (re)start so a stale consumer's late callbacks do nothing. */
  private generation = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly processor: EventProcessor,
    @Inject(LIVE_PUBLISHER) private readonly live: LivePublisher,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.get('CONSUMER_ENABLED') !== 'true') return;
    this.loop = this.supervise();
    // A failed start is retried inside supervise(); never crash the process.
    this.loop.catch((e) =>
      this.logger.error(`consumer loop ended: ${String(e)}`),
    );
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    await this.consumer?.disconnect().catch(() => undefined);
    await this.loop?.catch(() => undefined);
    await this.dlq?.close();
  }

  private async supervise(): Promise<void> {
    for (let attempt = 0; !this.stopping; attempt++) {
      try {
        await this.start();
        return;
      } catch (err) {
        const delay = Math.min(30000, 500 * 2 ** Math.min(attempt, 10));
        this.logger.warn(
          `consumer start failed (${String(err)}); retry in ${delay} ms`,
        );
        await this.consumer?.disconnect().catch(() => undefined);
        this.consumer = undefined;
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  /** Rebuild the consumer after an unexpected error (at most once per generation). */
  private restart(generation: number): void {
    if (this.stopping || generation !== this.generation) return;
    this.generation++;
    const old = this.consumer;
    this.consumer = undefined;
    this.loop = (async () => {
      await old?.disconnect().catch(() => undefined);
      await this.supervise();
    })();
    this.loop.catch((e) =>
      this.logger.error(`consumer loop ended: ${String(e)}`),
    );
  }

  private async start(): Promise<void> {
    const brokers = String(this.config.getOrThrow('KAFKA_BROKERS')).split(',');
    const clientId = String(this.config.getOrThrow('KAFKA_CLIENT_ID'));
    const topics = [
      String(this.config.getOrThrow('KAFKA_PAYMENTS_TOPIC')),
      String(this.config.getOrThrow('KAFKA_LEDGER_TOPIC')),
    ];
    const generation = ++this.generation;
    this.dlq ??= new KafkaDlqPublisher(brokers, clientId);
    const handler = new MessageHandler(
      this.processor,
      this.dlq,
      this.live,
      () => this.stopping,
      {
        maxDelayMs: Number(
          this.config.get('CONSUMER_RETRY_MAX_DELAY_MS') ?? 30000,
        ),
      },
    );

    const { KafkaJS } = await import('@confluentinc/kafka-javascript');
    const kafka = new KafkaJS.Kafka({
      kafkaJS: { brokers, clientId, retry: { retries: 1 } },
    });
    const consumer = kafka.consumer({
      kafkaJS: {
        groupId: String(this.config.getOrThrow('KAFKA_GROUP_ID')),
        // A new group replays history (the feed is rebuilt from the log).
        fromBeginning: true,
        // Offsets are committed by hand, after the database commit.
        autoCommit: false,
        allowAutoTopicCreation: false,
      },
    });
    this.consumer = consumer;
    await consumer.connect();
    await consumer.subscribe({ topics });
    await consumer.run({
      // Sequential per partition: ordering of one aggregate is preserved.
      eachMessage: async ({ topic, partition, message }) => {
        // After shutdown or a restart, never process (and so never commit)
        // another message: a later offset must not cover an aborted earlier one.
        if (this.stopping || generation !== this.generation) return;
        try {
          const delivery: Delivery = {
            topic,
            partition,
            offset: message.offset,
            key: message.key ? message.key.toString('utf8') : null,
            value: message.value,
            headers: headerStrings(message.headers as Record<string, unknown>),
          };
          const verdict = await handler.handle(delivery);
          if (verdict === 'aborted') return; // shutting down: redelivered later
          await consumer.commitOffsets([
            {
              topic,
              partition,
              offset: (BigInt(message.offset) + 1n).toString(),
            },
          ]);
        } catch (err) {
          // Anything unexpected (e.g. the commit failed): do not let the client
          // library stop silently; rebuild the consumer, the message is redelivered.
          this.logger.error(`consumer error, restarting: ${String(err)}`);
          this.restart(generation);
        }
      },
    });
    this.logger.log(
      `Consuming ${topics.join(', ')} as group ${String(this.config.get('KAFKA_GROUP_ID'))}`,
    );
  }
}

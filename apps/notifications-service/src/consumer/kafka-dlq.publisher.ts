import { Logger } from '@nestjs/common';
import type { Producer } from '@confluentinc/kafka-javascript/types/kafkajs';
import { Delivery, DlqSink } from './message-handler';

/** Dead-letter topic of a source topic (created by `kafka-init` in compose). */
export const dlqTopic = (topic: string): string => `${topic}.dlq`;

/**
 * Copies a message that can never be processed to `<topic>.dlq`, unchanged,
 * plus headers saying where it came from and why. The reason is a short
 * machine code; the error text is cut so a hostile payload cannot bloat it.
 */
export class KafkaDlqPublisher implements DlqSink {
  private readonly logger = new Logger('KafkaDlqPublisher');
  private producer?: Promise<Producer>;

  constructor(
    private readonly brokers: string[],
    private readonly clientId: string,
  ) {}

  async send(d: Delivery, reason: string, detail: string): Promise<void> {
    const producer = await this.connected();
    await producer.send({
      topic: dlqTopic(d.topic),
      messages: [
        {
          key: d.key,
          value: d.value,
          headers: {
            ...d.headers,
            'dlq-reason': reason,
            'dlq-detail': detail.slice(0, 200),
            'dlq-source-topic': d.topic,
            'dlq-source-partition': String(d.partition),
            'dlq-source-offset': d.offset,
          },
        },
      ],
    });
  }

  async close(): Promise<void> {
    const pending = this.producer;
    this.producer = undefined;
    if (!pending) return;
    await pending
      .then((p) => p.disconnect())
      .catch((e) =>
        this.logger.warn(`DLQ producer close failed: ${String(e)}`),
      );
  }

  private connected(): Promise<Producer> {
    this.producer ??= this.connect().catch((err: unknown) => {
      this.producer = undefined; // retry the connection on the next send
      throw err;
    });
    return this.producer;
  }

  private async connect(): Promise<Producer> {
    const { KafkaJS } = await import('@confluentinc/kafka-javascript');
    const kafka = new KafkaJS.Kafka({
      kafkaJS: {
        brokers: this.brokers,
        clientId: `${this.clientId}-dlq`,
        retry: { retries: 1 },
      },
    });
    const producer = kafka.producer({
      kafkaJS: {
        acks: -1,
        allowAutoTopicCreation: false,
        retry: { retries: 3 },
      },
      'message.timeout.ms': 5000,
    });
    try {
      await producer.connect();
    } catch (err) {
      await producer.disconnect().catch(() => undefined);
      throw err;
    }
    return producer;
  }
}

import { KafkaJS } from '@confluentinc/kafka-javascript';
import { randomUUID } from 'crypto';
import { brokers } from './helpers';

/**
 * Publishes envelopes exactly as the producers' outbox relays do (same
 * envelope, same headers), so the tests exercise the real wire format.
 */
export class TestProducer {
  private readonly producer = new KafkaJS.Kafka({
    kafkaJS: { brokers, clientId: 'notif-test-producer' },
  }).producer({ kafkaJS: { acks: -1, allowAutoTopicCreation: false } });

  async connect(): Promise<void> {
    await this.producer.connect();
  }
  async disconnect(): Promise<void> {
    await this.producer.disconnect();
  }

  envelope(
    type: string,
    aggregateId: string,
    payload: Record<string, unknown>,
    over: Record<string, unknown> = {},
  ) {
    return {
      eventId: randomUUID(),
      type,
      schemaVersion: 1,
      aggregateId,
      occurredAt: new Date().toISOString(),
      payload,
      ...over,
    };
  }

  async send(
    topic: string,
    key: string,
    value: string | object,
    headers: Record<string, string> = {},
  ): Promise<void> {
    await this.producer.send({
      topic,
      messages: [
        {
          key,
          value: typeof value === 'string' ? value : JSON.stringify(value),
          headers,
        },
      ],
    });
  }
}

export interface TransferPayloadOver {
  transferId: string;
  ownerId: string;
  recipientUserId?: string | null;
  state?: string;
  credit?: { amount: string; currency: string } | null;
  reason?: string | null;
}

export function statusPayload(o: TransferPayloadOver, terminal = true) {
  return {
    transferId: o.transferId,
    ownerId: o.ownerId,
    recipientUserId: o.recipientUserId ?? null,
    state: o.state ?? 'COMPLETED',
    amount: '10.00',
    currency: 'USD',
    credit: o.credit ?? null,
    ...(o.reason ? { reason: o.reason } : {}),
    terminal,
  };
}

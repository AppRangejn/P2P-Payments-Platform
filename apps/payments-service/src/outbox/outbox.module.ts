import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { KafkaOutboxPublisher } from './kafka-outbox-publisher';
import { OUTBOX_PUBLISHER, OutboxPublisher } from './outbox-publisher';
import { OutboxRelayStore } from './outbox-relay.store';
import { OutboxRelayWorker } from './outbox-relay.worker';

/**
 * Publishes the transactional outbox to Kafka (ADR 0001). Imported by
 * AppModule only: the test harness builds its own module list, so the HTTP
 * integration tests neither start the relay nor load the native Kafka client.
 */
@Module({
  providers: [
    OutboxRelayStore,
    OutboxRelayWorker,
    {
      provide: OUTBOX_PUBLISHER,
      inject: [ConfigService],
      // Builds no connection: the producer connects on first publish.
      useFactory: (config: ConfigService): OutboxPublisher =>
        new KafkaOutboxPublisher({
          brokers: String(config.get('KAFKA_BROKERS') ?? '')
            .split(',')
            .map((b) => b.trim())
            .filter(Boolean),
          clientId: String(config.get('KAFKA_CLIENT_ID') ?? 'payments-service'),
          publishTimeoutMs: Number(
            config.get('OUTBOX_PUBLISH_TIMEOUT_MS') ?? 5000,
          ),
        }),
    },
  ],
})
export class OutboxModule {}

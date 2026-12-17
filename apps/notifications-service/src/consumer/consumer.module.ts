import { Module } from '@nestjs/common';
import { ActivityModule } from '../activity/activity.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { EventProcessor } from './event-processor';
import { KafkaConsumerWorker } from './kafka-consumer.worker';

@Module({
  imports: [ActivityModule, RealtimeModule],
  providers: [EventProcessor, KafkaConsumerWorker],
  exports: [EventProcessor],
})
export class ConsumerModule {}

import { Module } from '@nestjs/common';
import { RetentionWorker } from './retention.worker';

/** Background cleanup of published outbox rows. */
@Module({ providers: [RetentionWorker], exports: [RetentionWorker] })
export class RetentionModule {}

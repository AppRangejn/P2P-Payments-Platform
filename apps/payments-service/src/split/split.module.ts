import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RateLimitModule } from '../rate-limit/rate-limit.module';
import { SagaModule } from '../saga/saga.module';
import { TransfersModule } from '../transfers/transfers.module';
import { SplitController } from './split.controller';
import { SplitReminderWorker } from './split-reminder.worker';
import { SplitService } from './split.service';

@Module({
  imports: [AuthModule, RateLimitModule, SagaModule, TransfersModule],
  controllers: [SplitController],
  providers: [SplitService, SplitReminderWorker],
  exports: [SplitService],
})
export class SplitModule {}

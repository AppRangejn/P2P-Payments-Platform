import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LedgerModule } from '../ledger/ledger.module';
import { AdminController } from './admin.controller';
import { EventLogService } from './event-log.service';
import { AdminGuard } from './admin.guard';

@Module({
  imports: [AuthModule, LedgerModule],
  controllers: [AdminController],
  providers: [AdminGuard, EventLogService],
})
export class AdminModule {}

import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LedgerClient } from '../ledger-client/ledger-client';
import { SagaExecutor } from './saga-executor';
import { TransferRepository } from './transfer-repository';
import { TransferWorker } from './transfer-worker';

@Module({
  imports: [AuthModule],
  providers: [TransferRepository, LedgerClient, SagaExecutor, TransferWorker],
  exports: [TransferWorker, TransferRepository, LedgerClient],
})
export class SagaModule {}

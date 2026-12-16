import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { ReconciliationService } from './reconciliation.service';
import { HoldExpiryWorker } from './hold-expiry.worker';
import { DomainExceptionFilter } from './domain-exception.filter';
import {
  LEDGER_OPTIONS,
  LedgerOptions,
  LedgerStore,
} from './infrastructure/ledger-store';

@Module({
  providers: [
    LedgerStore,
    HoldExpiryWorker,
    ReconciliationService,
    {
      provide: LEDGER_OPTIONS,
      inject: [ConfigService],
      useFactory: (config: ConfigService): LedgerOptions => ({
        lockTimeoutMs: Number(config.get('LEDGER_LOCK_TIMEOUT_MS') ?? 5000),
        statementTimeoutMs: Number(
          config.get('LEDGER_STATEMENT_TIMEOUT_MS') ?? 10000,
        ),
      }),
    },
    // Global: domain errors map to HTTP the same way from every controller.
    { provide: APP_FILTER, useClass: DomainExceptionFilter },
  ],
  exports: [LedgerStore, ReconciliationService],
})
export class LedgerModule {}

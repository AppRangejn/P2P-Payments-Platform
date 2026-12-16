import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { User } from '../auth/entities/user.entity';
import { LedgerModule } from '../ledger/ledger.module';
import { InternalController } from './internal.controller';
import { InternalLedgerService } from './internal-ledger.service';
import { ServiceTokenGuard } from './service-token.guard';

/** Service-to-service API of the ledger (payments saga). */
@Module({
  imports: [AuthModule, LedgerModule, TypeOrmModule.forFeature([User])],
  controllers: [InternalController],
  providers: [InternalLedgerService, ServiceTokenGuard],
})
export class InternalModule {}

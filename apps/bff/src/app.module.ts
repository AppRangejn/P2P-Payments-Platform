import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { AdminController } from './admin/admin.controller';
import { ActivityController } from './activity/activity.controller';
import { AuthModule } from './auth/auth.module';
import { CsrfGuard } from './auth/csrf.guard';
import { validateEnv } from './config/env.validation';
import { HealthController } from './health.controller';
import { ObservabilityModule } from './observability/observability.module';
import { OverviewController } from './overview/overview.controller';
import { SecurityHeadersMiddleware } from './security-headers.middleware';
import { RealtimeController } from './realtime/realtime.controller';
import {
  TICKET_KEY,
  TicketSigner,
  ticketKeyFromConfig,
} from './realtime/ticket.signer';
import { RateLimitModule } from './rate-limit/rate-limit.module';
import { SplitBillsController } from './split-bills/split-bills.controller';
import { TransfersController } from './transfers/transfers.controller';
import { WalletsController } from './wallets/wallets.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    ObservabilityModule,
    RateLimitModule,
    AuthModule,
  ],
  controllers: [
    HealthController,
    WalletsController,
    TransfersController,
    SplitBillsController,
    ActivityController,
    OverviewController,
    RealtimeController,
    AdminController,
  ],
  // CSRF applies to every state-changing route, including ones added later.
  providers: [
    { provide: APP_GUARD, useClass: CsrfGuard },
    // Loaded once at startup: a missing or wrong key stops the process.
    {
      provide: TICKET_KEY,
      inject: [ConfigService],
      useFactory: ticketKeyFromConfig,
    },
    TicketSigner,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(SecurityHeadersMiddleware).forRoutes('*');
  }
}

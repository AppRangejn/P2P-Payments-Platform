import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ActivityController } from './activity/activity.controller';
import { AuthModule } from './auth/auth.module';
import { CsrfGuard } from './auth/csrf.guard';
import { validateEnv } from './config/env.validation';
import { HealthController } from './health.controller';
import { ObservabilityModule } from './observability/observability.module';
import { OverviewController } from './overview/overview.controller';
import { SecurityHeadersMiddleware } from './security-headers.middleware';
import { RateLimitModule } from './rate-limit/rate-limit.module';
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
    ActivityController,
    OverviewController,
  ],
  // CSRF applies to every state-changing route, including ones added later.
  providers: [{ provide: APP_GUARD, useClass: CsrfGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(SecurityHeadersMiddleware).forRoutes('*');
  }
}

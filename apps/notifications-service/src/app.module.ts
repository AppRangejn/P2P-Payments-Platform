import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ActivityModule } from './activity/activity.module';
import { AuthModule } from './auth/auth.module';
import { validateEnv } from './config/env.validation';
import { ConsumerModule } from './consumer/consumer.module';
import { postgresOptions } from './database/postgres-options';
import { HealthController } from './health.controller';
import { ObservabilityModule } from './observability/observability.module';
import { RealtimeModule } from './realtime/realtime.module';
import { RetentionModule } from './retention/retention.module';

/**
 * notifications-service: consumes domain events (payments, ledger), keeps the
 * user's activity feed and pushes live updates over WebSocket (ADR 0009).
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        ...postgresOptions({
          host: config.getOrThrow('DATABASE_HOST'),
          port: config.getOrThrow('DATABASE_PORT'),
          username: config.getOrThrow('DATABASE_USER'),
          password: config.getOrThrow('DATABASE_PASSWORD'),
          database: config.getOrThrow('DATABASE_NAME'),
          poolMax: config.getOrThrow('DATABASE_POOL_MAX'),
        }),
      }),
    }),
    ObservabilityModule,
    AuthModule,
    ActivityModule,
    RealtimeModule,
    ConsumerModule,
    RetentionModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}

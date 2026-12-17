import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from './auth/auth.module';
import { ObservabilityModule } from './observability/observability.module';
import { validateEnv } from './config/env.validation';
import { postgresOptions } from './database/postgres-options';
import { OutboxModule } from './outbox/outbox.module';
import { RetentionModule } from './retention/retention.module';
import { SagaModule } from './saga/saga.module';
import { SplitModule } from './split/split.module';
import { TransfersModule } from './transfers/transfers.module';

import { HealthController } from './health.controller';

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
        autoLoadEntities: true,
      }),
    }),
    ObservabilityModule,
    AuthModule,
    TransfersModule,
    SplitModule,
    SagaModule,
    OutboxModule,
    RetentionModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}

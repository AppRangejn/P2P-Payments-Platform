import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from './auth/auth.module';
import { ObservabilityModule } from './observability/observability.module';
import { WalletsModule } from './wallets/wallets.module';
import { AdminModule } from './admin/admin.module';
import { InternalModule } from './internal/internal.module';
import { OutboxModule } from './outbox/outbox.module';
import { RetentionModule } from './retention/retention.module';
import { User } from './auth/entities/user.entity';
import { Wallet } from './wallets/entities/wallet.entity';
import { validateEnv } from './config/env.validation';
import { postgresOptions } from './database/postgres-options';

import { HealthController } from './health.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        ...postgresOptions({
          host: config.getOrThrow('DATABASE_HOST'),
          port: config.getOrThrow<number>('DATABASE_PORT'),
          username: config.getOrThrow('DATABASE_USER'),
          password: config.getOrThrow('DATABASE_PASSWORD'),
          database: config.getOrThrow('DATABASE_NAME'),
          poolMax: config.getOrThrow<number>('DATABASE_POOL_MAX'),
        }),
        // Schema comes from migrations (run before start), not synchronize.
        entities: [User, Wallet],
      }),
    }),
    ObservabilityModule,
    AuthModule,
    WalletsModule,
    InternalModule,
    AdminModule,
    OutboxModule,
    RetentionModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}

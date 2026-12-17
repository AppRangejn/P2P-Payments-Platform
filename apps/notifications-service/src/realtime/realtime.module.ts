import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { ActivityModule } from '../activity/activity.module';
import { AuthModule } from '../auth/auth.module';
import { FanOut, LIVE_PUBLISHER, LocalFanOut, RedisFanOut } from './fanout';
import { RealtimeServer } from './realtime.server';
import { FANOUT } from './realtime.tokens';
import {
  LocalTicketStore,
  RedisTicketStore,
  TICKET_STORE,
  TicketStore,
} from './ticket-store';

@Module({
  imports: [AuthModule, ActivityModule],
  providers: [
    {
      provide: FANOUT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): FanOut => {
        const host = String(config.get('REDIS_HOST') ?? '');
        if (host === '') return new LocalFanOut();
        const options = {
          host,
          port: Number(config.get('REDIS_PORT') ?? 6379),
          password: String(config.get('REDIS_PASSWORD') ?? '') || undefined,
          // A down Redis must not stop the service or block startup: pushes
          // are best effort, the feed catches clients up.
          lazyConnect: false,
          maxRetriesPerRequest: 2,
        };
        return new RedisFanOut(new Redis(options), new Redis(options));
      },
    },
    { provide: LIVE_PUBLISHER, useExisting: FANOUT },
    {
      provide: TICKET_STORE,
      inject: [ConfigService],
      useFactory: (config: ConfigService): TicketStore => {
        const host = String(config.get('REDIS_HOST') ?? '');
        if (host === '') return new LocalTicketStore();
        return new RedisTicketStore(
          new Redis({
            host,
            port: Number(config.get('REDIS_PORT') ?? 6379),
            password: String(config.get('REDIS_PASSWORD') ?? '') || undefined,
            // Fail fast: a ticket check must not hang a socket (fails closed).
            enableOfflineQueue: false,
            maxRetriesPerRequest: 1,
            commandTimeout: 500,
            retryStrategy: (n) => Math.min(n * 200, 2000),
          }).on('error', () => undefined),
        );
      },
    },
    RealtimeServer,
  ],
  exports: [LIVE_PUBLISHER, RealtimeServer],
})
export class RealtimeModule {}

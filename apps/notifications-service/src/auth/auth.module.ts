import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ACCESS_KEYS,
  AccessTokenVerifier,
  accessKeysFromConfig,
} from './access-token.verifier';
import { JwtAuthGuard } from './jwt-auth.guard';
import {
  TICKET_KEYS,
  TicketVerifier,
  ticketKeysFromConfig,
} from './ticket.verifier';

/** Keys are loaded and validated once at startup (a bad key stops the process). */
@Module({
  providers: [
    {
      provide: ACCESS_KEYS,
      inject: [ConfigService],
      useFactory: accessKeysFromConfig,
    },
    {
      provide: TICKET_KEYS,
      inject: [ConfigService],
      useFactory: ticketKeysFromConfig,
    },
    AccessTokenVerifier,
    TicketVerifier,
    JwtAuthGuard,
  ],
  exports: [AccessTokenVerifier, TicketVerifier, JwtAuthGuard],
})
export class AuthModule {}

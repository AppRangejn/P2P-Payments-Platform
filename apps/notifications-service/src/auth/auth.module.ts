import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ACCESS_KEYS,
  AccessTokenVerifier,
  accessKeysFromConfig,
} from './access-token.verifier';
import { JwtAuthGuard } from './jwt-auth.guard';

/** Keys are loaded and validated once at startup (a bad key stops the process). */
@Module({
  providers: [
    {
      provide: ACCESS_KEYS,
      inject: [ConfigService],
      useFactory: accessKeysFromConfig,
    },
    AccessTokenVerifier,
    JwtAuthGuard,
  ],
  exports: [AccessTokenVerifier, JwtAuthGuard],
})
export class AuthModule {}

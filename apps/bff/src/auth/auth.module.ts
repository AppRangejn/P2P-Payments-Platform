import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Upstreams } from '../upstream/upstreams';
import {
  ACCESS_KEYS,
  AccessTokenVerifier,
  accessKeysFromConfig,
} from './access-token.verifier';
import { AuthController } from './auth.controller';
import { CsrfGuard } from './csrf.guard';
import { SessionGuard } from './session.guard';

@Global()
@Module({
  controllers: [AuthController],
  providers: [
    Upstreams,
    {
      provide: ACCESS_KEYS,
      inject: [ConfigService],
      useFactory: accessKeysFromConfig,
    },
    AccessTokenVerifier,
    SessionGuard,
    CsrfGuard,
  ],
  exports: [Upstreams, AccessTokenVerifier, SessionGuard, CsrfGuard],
})
export class AuthModule {}

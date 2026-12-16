import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { JwtAuthGuard } from './jwt-auth.guard';
import { JwtStrategy } from './jwt.strategy';
import { ServiceTokenSigner } from './service-token-signer';
import { TOKEN_KEYS, tokenKeysFromConfig } from './token-keys';

/**
 * Key material is loaded and validated once at startup (a missing, wrong
 * curve or mismatched key stops the process, naming the file, never its
 * contents).
 */
@Module({
  imports: [PassportModule],
  providers: [
    {
      provide: TOKEN_KEYS,
      inject: [ConfigService],
      useFactory: tokenKeysFromConfig,
    },
    JwtStrategy,
    JwtAuthGuard,
    ServiceTokenSigner,
  ],
  exports: [JwtAuthGuard, ServiceTokenSigner],
})
export class AuthModule {}

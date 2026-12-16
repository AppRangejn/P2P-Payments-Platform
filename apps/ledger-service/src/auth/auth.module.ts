import { RateLimitModule } from '../rate-limit/rate-limit.module';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { User } from './entities/user.entity';
import { JwtStrategy } from './strategies/jwt.strategy';
import { TOKEN_KEYS, tokenKeysFromConfig } from './token-keys';

@Module({
  imports: [
    TypeOrmModule.forFeature([User]),
    PassportModule,
    JwtModule.register({}),
    RateLimitModule,
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    JwtStrategy,
    // Keys are loaded and checked once at startup (fail fast, ADR 0005).
    {
      provide: TOKEN_KEYS,
      inject: [ConfigService],
      useFactory: tokenKeysFromConfig,
    },
  ],
  exports: [JwtStrategy, PassportModule, TOKEN_KEYS],
})
export class AuthModule {}

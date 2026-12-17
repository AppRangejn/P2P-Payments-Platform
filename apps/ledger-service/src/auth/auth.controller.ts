import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { RATE_LIMITS, RateLimit } from '../rate-limit/rate-limit.policy';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';

// Every route here declares its limits (ADR 0006); test/rate-limit checks it.
@ApiTags('auth')
@ApiResponse({ status: 429, description: 'Rate limit exceeded' })
@Controller('auth')
@UseGuards(ThrottlerGuard)
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('register')
  @RateLimit(RATE_LIMITS.register)
  @ApiOperation({ summary: 'Register a user' })
  register(@Body() dto: RegisterDto) {
    return this.auth.register(dto);
  }

  @Post('login')
  @RateLimit(RATE_LIMITS.login)
  @ApiOperation({ summary: 'Log in: access + refresh tokens' })
  @ApiResponse({ status: 401, description: 'Wrong credentials' })
  login(@Body() dto: LoginDto) {
    return this.auth.login(dto);
  }

  @Post('refresh')
  @RateLimit(RATE_LIMITS.refresh)
  @ApiOperation({ summary: 'Rotate the refresh token' })
  @ApiResponse({ status: 401, description: 'Invalid or reused refresh token' })
  refresh(@Body() dto: RefreshDto) {
    return this.auth.refresh(dto.refreshToken);
  }

  @Post('logout')
  @HttpCode(204)
  @RateLimit(RATE_LIMITS.refresh)
  @ApiOperation({ summary: 'Revoke the refresh token (idempotent)' })
  @ApiResponse({ status: 204, description: 'Token revoked or already invalid' })
  async logout(@Body() dto: RefreshDto): Promise<void> {
    await this.auth.logout(dto.refreshToken);
  }
}

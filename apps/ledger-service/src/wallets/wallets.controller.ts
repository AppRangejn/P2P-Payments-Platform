import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { Response } from 'express';
import { RATE_LIMITS, RateLimit } from '../rate-limit/rate-limit.policy';
import { parseCorrelationId, parseIdempotencyKey } from '../ledger/idempotency';
import { reply } from '../ledger/http-reply';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WalletsService } from './wallets.service';
import { DepositDto } from './dto/deposit.dto';
import { WithdrawDto } from './dto/withdraw.dto';
import { CreateWalletDto } from './dto/create-wallet.dto';

interface AuthenticatedRequest {
  user: { userId: string; email: string; role: string };
}

@ApiTags('wallets')
@ApiBearerAuth('user-token')
@ApiResponse({ status: 401, description: 'Missing or invalid access token' })
@Controller('wallets')
@UseGuards(JwtAuthGuard)
export class WalletsController {
  constructor(private readonly wallets: WalletsService) {}

  @Post()
  @ApiOperation({ summary: 'Get or create my wallet in a currency' })
  create(@Request() req: AuthenticatedRequest, @Body() dto: CreateWalletDto) {
    return this.wallets.getOrCreateForUser(req.user.userId, dto.currency);
  }

  @Get()
  @ApiOperation({ summary: 'My wallets with balances' })
  list(@Request() req: AuthenticatedRequest) {
    return this.wallets.listForUser(req.user.userId);
  }

  // F2: the id must be a UUID (400 otherwise) and the wallet must belong to
  // the authenticated user (checked in the service, 404 otherwise).
  @Get(':id')
  @ApiOperation({ summary: 'One of my wallets' })
  @ApiResponse({ status: 404, description: 'Not found or not mine' })
  getOne(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.wallets.getById(id, req.user.userId);
  }

  // Optional `Idempotency-Key`: a retry with the same key and body returns the
  // stored response (header `Idempotent-Replayed: true`) without moving money
  // again; the same key with a different body is a 422.
  // Class guard JwtAuthGuard runs first, so only authenticated callers spend
  // the per-user budget (ADR 0006).
  @Post(':id/deposit')
  @UseGuards(ThrottlerGuard)
  @RateLimit(RATE_LIMITS.money)
  @ApiOperation({ summary: 'Deposit (idempotent with Idempotency-Key)' })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiResponse({ status: 422, description: 'Same key with a different body' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  async deposit(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DepositDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const options = {
      idempotencyKey: parseIdempotencyKey(idempotencyKey),
      correlationId: parseCorrelationId(correlationId),
    };
    res.setHeader('X-Correlation-Id', options.correlationId);
    return reply(res, await this.wallets.deposit(id, req.user.userId, dto.amount, options));
  }

  // Class guard JwtAuthGuard runs first, so only authenticated callers spend
  // the per-user budget (ADR 0006).
  @Post(':id/withdraw')
  @UseGuards(ThrottlerGuard)
  @RateLimit(RATE_LIMITS.money)
  @ApiOperation({ summary: 'Withdraw (idempotent with Idempotency-Key)' })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ApiResponse({ status: 400, description: 'Insufficient funds' })
  @ApiResponse({ status: 422, description: 'Same key with a different body' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  async withdraw(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: WithdrawDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const options = {
      idempotencyKey: parseIdempotencyKey(idempotencyKey),
      correlationId: parseCorrelationId(correlationId),
    };
    res.setHeader('X-Correlation-Id', options.correlationId);
    return reply(res, await this.wallets.withdraw(id, req.user.userId, dto.amount, options));
  }
}

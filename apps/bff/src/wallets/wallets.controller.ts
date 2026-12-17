import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { correlationOf } from '../auth/auth.controller';
import { SessionGuard, SessionRequest } from '../auth/session.guard';
import { idempotencyKeyOf } from '../common/headers';
import {
  POLICIES,
  RateLimit,
  RateLimitGuard,
} from '../rate-limit/rate-limit.guard';
import { relay } from '../upstream/proxy';
import { Upstreams } from '../upstream/upstreams';
import { AmountDto, CreateWalletDto } from './dto/wallet.dto';

/**
 * Wallet screens (ledger). Ownership is enforced by ledger from the forwarded
 * token (404 for a wallet that is not yours); the BFF adds no user id.
 */
@ApiTags('wallets')
@ApiCookieAuth()
@Controller('wallets')
@UseGuards(SessionGuard)
export class WalletsController {
  constructor(private readonly upstreams: Upstreams) {}

  @Get()
  @ApiOperation({ summary: 'My wallets with balances' })
  async list(
    @Req() req: SessionRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    return relay(
      await this.upstreams.ledger.request({
        method: 'GET',
        path: '/wallets',
        token: req.accessToken,
        correlationId: correlationOf(req),
      }),
      res,
    );
  }

  @Post()
  @ApiOperation({ summary: 'Get or create my wallet in a currency' })
  async create(
    @Req() req: SessionRequest,
    @Body() dto: CreateWalletDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return relay(
      await this.upstreams.ledger.request({
        method: 'POST',
        path: '/wallets',
        token: req.accessToken,
        body: dto,
        correlationId: correlationOf(req),
      }),
      res,
    );
  }

  @Get(':id')
  @ApiOperation({ summary: 'One of my wallets' })
  async one(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return relay(
      await this.upstreams.ledger.request({
        method: 'GET',
        path: `/wallets/${id}`,
        token: req.accessToken,
        correlationId: correlationOf(req),
      }),
      res,
    );
  }

  @Post(':id/deposit')
  @HttpCode(201)
  @UseGuards(RateLimitGuard)
  @RateLimit(POLICIES.money)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    summary: 'Deposit (Idempotency-Key required, passed through)',
  })
  deposit(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AmountDto,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.money('deposit', req, id, dto, key, res);
  }

  @Post(':id/withdraw')
  @HttpCode(201)
  @UseGuards(RateLimitGuard)
  @RateLimit(POLICIES.money)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    summary: 'Withdraw (Idempotency-Key required, passed through)',
  })
  withdraw(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AmountDto,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.money('withdraw', req, id, dto, key, res);
  }

  private async money(
    op: 'deposit' | 'withdraw',
    req: SessionRequest,
    id: string,
    dto: AmountDto,
    rawKey: string | undefined,
    res: Response,
  ) {
    const key = idempotencyKeyOf(rawKey, true);
    return relay(
      await this.upstreams.ledger.request({
        method: 'POST',
        path: `/wallets/${id}/${op}`,
        token: req.accessToken,
        body: dto,
        // The key is REQUIRED (stricter than ledger, where it is optional): a
        // keyed call can be retried safely after a lost answer, an unkeyed one
        // could apply twice (invariant 5).
        idempotencyKey: key,
        correlationId: correlationOf(req),
      }),
      res,
    );
  }
}

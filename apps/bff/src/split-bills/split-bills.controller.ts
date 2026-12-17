import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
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
import {
  CreateSplitBillDto,
  PaySplitShareDto,
  SplitListQueryDto,
  splitListQueryString,
} from './dto/split-bill.dto';

/**
 * Split Bill routes (spec §4.2). Pure relay to payments, which owns the rules
 * and the authorization: the session token is the only identity forwarded,
 * so a client cannot ask for someone else's bill by naming a user.
 */
@ApiTags('split-bills')
@ApiCookieAuth()
@Controller('split-bills')
@UseGuards(SessionGuard)
export class SplitBillsController {
  constructor(private readonly upstreams: Upstreams) {}

  /** `Idempotency-Key` is REQUIRED; same key + same body returns the same bill. */
  @Post()
  @HttpCode(201)
  @UseGuards(RateLimitGuard)
  @RateLimit(POLICIES.createSplitBill)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Create a group bill (idempotent)' })
  async create(
    @Req() req: SessionRequest,
    @Body() dto: CreateSplitBillDto,
    @Headers('idempotency-key') rawKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return relay(
      await this.upstreams.payments.request({
        method: 'POST',
        path: '/split-bills',
        token: req.accessToken,
        body: dto,
        idempotencyKey: idempotencyKeyOf(rawKey, true),
        correlationId: correlationOf(req),
      }),
      res,
    );
  }

  @Get()
  @ApiOperation({ summary: 'My bills (as initiator and/or participant)' })
  async list(
    @Req() req: SessionRequest,
    @Query() query: SplitListQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return relay(
      await this.upstreams.payments.request({
        method: 'GET',
        path: `/split-bills${splitListQueryString(query)}`,
        token: req.accessToken,
        correlationId: correlationOf(req),
      }),
      res,
    );
  }

  @Get(':id')
  @ApiOperation({ summary: 'One of my bills' })
  async get(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return relay(
      await this.upstreams.payments.request({
        method: 'GET',
        path: `/split-bills/${id}`,
        token: req.accessToken,
        correlationId: correlationOf(req),
      }),
      res,
    );
  }

  /** Starts an ordinary transfer for my share (202); follow it like a transfer. */
  @Post(':id/shares/:shareId/pay')
  @HttpCode(202)
  @UseGuards(RateLimitGuard)
  @RateLimit(POLICIES.createTransfer)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Pay my share of a bill (idempotent)' })
  async pay(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('shareId', ParseUUIDPipe) shareId: string,
    @Body() dto: PaySplitShareDto,
    @Headers('idempotency-key') rawKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return relay(
      await this.upstreams.payments.request({
        method: 'POST',
        path: `/split-bills/${id}/shares/${shareId}/pay`,
        token: req.accessToken,
        body: dto,
        idempotencyKey: idempotencyKeyOf(rawKey, true),
        correlationId: correlationOf(req),
      }),
      res,
    );
  }
}

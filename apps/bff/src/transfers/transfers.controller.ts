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
import { CreateTransferDto } from './dto/create-transfer.dto';

@ApiTags('transfers')
@ApiCookieAuth()
@Controller('transfers')
@UseGuards(SessionGuard)
export class TransfersController {
  constructor(private readonly upstreams: Upstreams) {}

  /**
   * 202: the saga runs in the background; poll `GET /transfers/:id` or follow
   * the WebSocket. `Idempotency-Key` is REQUIRED and passed through unchanged:
   * payments enforces "same key, same body -> same transfer, one effect". The
   * key makes the call safe to repeat, so the BFF may retry it after a timeout.
   */
  @Post()
  @HttpCode(202)
  @UseGuards(RateLimitGuard)
  @RateLimit(POLICIES.createTransfer)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ summary: 'Start a transfer (idempotent, asynchronous)' })
  async create(
    @Req() req: SessionRequest,
    @Body() dto: CreateTransferDto,
    @Headers('idempotency-key') rawKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = idempotencyKeyOf(rawKey, true);
    return relay(
      await this.upstreams.payments.request({
        method: 'POST',
        path: '/transfers',
        token: req.accessToken,
        body: dto,
        idempotencyKey: key,
        correlationId: correlationOf(req),
      }),
      res,
    );
  }

  @Get(':id')
  @ApiOperation({ summary: 'Status of one of my transfers' })
  async status(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return relay(
      await this.upstreams.payments.request({
        method: 'GET',
        path: `/transfers/${id}`,
        token: req.accessToken,
        correlationId: correlationOf(req),
      }),
      res,
    );
  }
}

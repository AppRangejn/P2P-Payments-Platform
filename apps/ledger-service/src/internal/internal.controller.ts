import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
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
import { Response } from 'express';
import { reply } from '../ledger/http-reply';
import { parseCorrelationId, parseIdempotencyKey } from '../ledger/idempotency';
import {
  CaptureHoldDto,
  PlaceHoldDto,
  ReleaseHoldDto,
  ResolveAccountDto,
} from './dto/internal.dto';
import { CallContext, InternalLedgerService } from './internal-ledger.service';
import { InternalRequest, ServiceTokenGuard } from './service-token.guard';

/**
 * Internal API for the transfer saga in payments-service (ADR 0004/0005).
 * Service tokens only; not meant to be routed by the BFF. Every money
 * command requires an `Idempotency-Key`, because the saga retries on
 * timeouts and must get the stored outcome instead of a second effect.
 */
@ApiTags('internal (service token)')
@ApiBearerAuth('service-token')
@ApiResponse({ status: 401, description: 'Missing or invalid service token' })
@Controller('internal/v1')
@UseGuards(ServiceTokenGuard)
export class InternalController {
  constructor(private readonly ledger: InternalLedgerService) {}

  @Post('accounts/resolve')
  @ApiOperation({ summary: 'Resolve a user/email to a ledger account' })
  @HttpCode(200)
  resolve(
    @Request() req: InternalRequest,
    @Body() dto: ResolveAccountDto,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const id = parseCorrelationId(correlationId);
    res.setHeader('X-Correlation-Id', id);
    return this.ledger.resolveAccount(dto, {
      actor: req.actor,
      correlationId: id,
    });
  }

  @Post('holds')
  @ApiOperation({ summary: 'Place a hold' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  async placeHold(
    @Request() req: InternalRequest,
    @Body() dto: PlaceHoldDto,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ctx = context(req, key, correlationId, res);
    return reply(res, await this.ledger.placeHold(dto, ctx));
  }

  @Post('holds/:holdId/release')
  @ApiOperation({ summary: 'Release a hold' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  async release(
    @Request() req: InternalRequest,
    @Param('holdId', ParseUUIDPipe) holdId: string,
    @Body() dto: ReleaseHoldDto,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ctx = context(req, key, correlationId, res);
    return reply(res, await this.ledger.releaseHold(holdId, dto, ctx));
  }

  @Post('holds/:holdId/capture')
  @ApiOperation({ summary: 'Capture a hold: one ledger transaction' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  async capture(
    @Request() req: InternalRequest,
    @Param('holdId', ParseUUIDPipe) holdId: string,
    @Body() dto: CaptureHoldDto,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ctx = context(req, key, correlationId, res);
    return reply(res, await this.ledger.captureHold(holdId, dto, ctx));
  }
}

function context(
  req: InternalRequest,
  rawKey: string | undefined,
  rawCorrelationId: string | undefined,
  res: Response,
): CallContext {
  const idempotencyKey = parseIdempotencyKey(rawKey);
  if (!idempotencyKey) {
    throw new BadRequestException('Idempotency-Key header is required');
  }
  const correlationId = parseCorrelationId(rawCorrelationId);
  res.setHeader('X-Correlation-Id', correlationId);
  return { actor: req.actor, idempotencyKey, correlationId };
}

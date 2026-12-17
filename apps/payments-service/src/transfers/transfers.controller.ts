import {
  BadRequestException,
  Body,
  Controller,
  Get,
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
import { ThrottlerGuard } from '@nestjs/throttler';
import { Response } from 'express';
import { AuthUser } from '../auth/jwt.strategy';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { parseCorrelationId, parseIdempotencyKey } from '../common/idempotency';
import { RATE_LIMITS, RateLimit } from '../rate-limit/rate-limit.policy';
import { CreateTransferDto } from './dto/create-transfer.dto';
import { TransfersService } from './transfers.service';
import { currentTraceparent } from '../observability/trace-context';

interface AuthenticatedRequest {
  user: AuthUser;
}

// W3C Trace Context; anything else is dropped (it goes into events/logs).
const TRACEPARENT = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

@ApiTags('transfers')
@ApiBearerAuth('user-token')
@ApiResponse({ status: 401, description: 'Missing or invalid access token' })
@Controller('transfers')
@UseGuards(JwtAuthGuard)
export class TransfersController {
  constructor(private readonly transfers: TransfersService) {}

  /**
   * Starts a transfer. 202: the saga runs in the background; poll
   * `GET /transfers/:id`. `Idempotency-Key` is required: a retry with the
   * same key and body returns the same transfer (`Idempotent-Replayed: true`),
   * the same key with another body is 422.
   */
  // Method guard runs after the class-level JwtAuthGuard: a bad token is 401
  // and spends nobody's budget (ADR 0006). Status polling is not limited.
  @Post()
  @UseGuards(ThrottlerGuard)
  @RateLimit(RATE_LIMITS.createTransfer)
  @HttpCode(202)
  @ApiOperation({ summary: 'Start a transfer (saga runs in the background)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiResponse({ status: 202, description: 'Accepted; poll GET /transfers/:id' })
  @ApiResponse({ status: 400, description: 'Invalid body or missing Idempotency-Key' })
  @ApiResponse({ status: 422, description: 'Same key with a different body, or a rule violation' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  async create(
    @Request() req: AuthenticatedRequest,
    @Body() dto: CreateTransferDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('traceparent') traceparent: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    if (key === undefined) {
      throw new BadRequestException('Idempotency-Key header is required');
    }
    const correlation = parseCorrelationId(correlationId);
    res.setHeader('X-Correlation-Id', correlation);
    const { transfer, replayed } = await this.transfers.create(dto, {
      ownerId: req.user.userId,
      idempotencyKey: key,
      correlationId: correlation,
      // The server span (when tracing is on) already continues a valid
      // incoming traceparent; the header is the fallback when it is off.
      traceparent:
        currentTraceparent() ??
        (traceparent !== undefined && TRACEPARENT.test(traceparent)
          ? traceparent
          : undefined),
    });
    res.setHeader('Location', `/transfers/${transfer.id}`);
    if (replayed) res.setHeader('Idempotent-Replayed', 'true');
    return transfer;
  }

  @Get(':id')
  @ApiOperation({ summary: 'Status of one of my transfers' })
  @ApiResponse({ status: 404, description: 'Not found or not mine' })
  getStatus(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.transfers.getStatus(id, req.user.userId);
  }
}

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
  Query,
  Request,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ThrottlerGuard } from '@nestjs/throttler';
import { Response } from 'express';
import { AuthUser } from '../auth/jwt.strategy';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { parseCorrelationId, parseIdempotencyKey } from '../common/idempotency';
import { currentTraceparent } from '../observability/trace-context';
import { RATE_LIMITS, RateLimit } from '../rate-limit/rate-limit.policy';
import {
  CreateSplitBillDto,
  PaySplitShareDto,
} from './dto/create-split-bill.dto';
import { SplitService } from './split.service';

interface AuthenticatedRequest {
  user: AuthUser;
}

const TRACEPARENT = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;
const MAX_LIMIT = 50;

@ApiTags('split-bills')
@ApiBearerAuth('user-token')
@ApiResponse({ status: 401, description: 'Missing or invalid access token' })
@Controller('split-bills')
@UseGuards(JwtAuthGuard)
export class SplitController {
  constructor(private readonly split: SplitService) {}

  /**
   * Creates a bill. `Idempotency-Key` is required: the same key and body
   * returns the same bill (`Idempotent-Replayed: true`, 200), another body is 422.
   */
  @Post()
  @UseGuards(ThrottlerGuard)
  @RateLimit(RATE_LIMITS.createSplitBill)
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a group bill (idempotent)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiResponse({ status: 200, description: 'Replay of an earlier request with the same key' })
  @ApiResponse({ status: 422, description: 'Rule violation, unknown participant, or same key with a different body' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  async create(
    @Request() req: AuthenticatedRequest,
    @Body() dto: CreateSplitBillDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Headers('traceparent') traceparent: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    if (key === undefined) {
      throw new BadRequestException('Idempotency-Key header is required');
    }
    // The payee of every share is the initiator's verified email.
    if (!req.user.email) throw new UnauthorizedException();
    const correlation = parseCorrelationId(correlationId);
    res.setHeader('X-Correlation-Id', correlation);
    const { bill, replayed } = await this.split.create(dto, {
      userId: req.user.userId,
      email: req.user.email,
      idempotencyKey: key,
      correlationId: correlation,
      traceparent:
        currentTraceparent() ??
        (traceparent !== undefined && TRACEPARENT.test(traceparent)
          ? traceparent
          : undefined),
    });
    res.setHeader('Location', `/split-bills/${bill.id}`);
    if (replayed) {
      res.setHeader('Idempotent-Replayed', 'true');
      res.status(200);
    }
    return bill;
  }

  @Get()
  @ApiOperation({ summary: 'My bills (as initiator and/or participant)' })
  @ApiQuery({ name: 'role', required: false, enum: ['initiator', 'participant'] })
  @ApiQuery({ name: 'limit', required: false, description: '1-50, default 20' })
  @ApiQuery({ name: 'cursor', required: false, description: 'Opaque cursor from a previous page' })
  list(
    @Request() req: AuthenticatedRequest,
    @Query('role') role?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    if (role !== undefined && role !== 'initiator' && role !== 'participant') {
      throw new BadRequestException('role must be initiator or participant');
    }
    let n = 20;
    if (limit !== undefined) {
      n = Number(limit);
      if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
        throw new BadRequestException(`limit must be 1-${MAX_LIMIT}`);
      }
    }
    return this.split.list(req.user.userId, { role, limit: n, cursor });
  }

  /**
   * Pays my share: starts an ordinary transfer to the initiator (202); follow
   * it with `GET /transfers/:id` or the WebSocket. `Idempotency-Key` required.
   */
  @Post(':id/shares/:shareId/pay')
  @UseGuards(ThrottlerGuard)
  @RateLimit(RATE_LIMITS.createTransfer)
  @HttpCode(202)
  @ApiOperation({ summary: 'Pay my share (an ordinary transfer, idempotent)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiResponse({ status: 404, description: 'Bill/share not found or not mine' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  async pay(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('shareId', ParseUUIDPipe) shareId: string,
    @Body() dto: PaySplitShareDto,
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
    const { transfer, replayed } = await this.split.pay(id, shareId, dto, {
      userId: req.user.userId,
      idempotencyKey: key,
      correlationId: correlation,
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
  @ApiOperation({ summary: 'One of my bills (a participant sees only their own share)' })
  @ApiResponse({ status: 404, description: 'Not found or not mine' })
  get(
    @Request() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.split.get(id, req.user.userId);
  }
}

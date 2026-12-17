import {
  BadGatewayException,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { correlationOf } from '../auth/auth.controller';
import {
  AdminGuard,
  SessionGuard,
  SessionRequest,
} from '../auth/session.guard';
import {
  POLICIES,
  RateLimit,
  RateLimitGuard,
} from '../rate-limit/rate-limit.guard';
import { relay } from '../upstream/proxy';
import { Upstreams } from '../upstream/upstreams';
import {
  EventLogQueryDto,
  ReconciliationQueryDto,
  SagaTimingsQueryDto,
  TracesQueryDto,
} from './dto/admin-query.dto';
import { parseTraces } from './jaeger-model';
import { SAGA_OPERATIONS, dedupeTraces, sagaTimings } from './saga-timings';
import { summarizeAll } from './trace-summary';

/**
 * Admin / observability endpoints (spec §4.2 "Admin"). Order of guards:
 * session (401), admin role (403), then the per-user rate limit, so only a
 * real admin spends the budget. Ledger enforces the role again on its own
 * endpoints; the Jaeger-backed ones rely on this guard.
 */
@ApiTags('admin')
@ApiCookieAuth()
@Controller('admin')
@UseGuards(SessionGuard, AdminGuard, RateLimitGuard)
@RateLimit(POLICIES.admin)
export class AdminController {
  constructor(private readonly upstreams: Upstreams) {}

  @Get('wallets/:id/events')
  @ApiOperation({ summary: 'Event log of one wallet, chronological (ledger)' })
  async events(
    @Req() req: SessionRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: EventLogQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const qs = new URLSearchParams();
    if (query.after !== undefined) qs.set('after', String(query.after));
    if (query.limit !== undefined) qs.set('limit', String(query.limit));
    return this.ledger(req, `/admin/v1/wallets/${id}/events`, qs, res);
  }

  @Get('reconciliation')
  @ApiOperation({
    summary: 'Global zero-sum check and balance rebuild (ledger)',
  })
  async reconciliation(
    @Req() req: SessionRequest,
    @Query() query: ReconciliationQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const qs = new URLSearchParams();
    if (query.from) qs.set('from', query.from);
    if (query.to) qs.set('to', query.to);
    return this.ledger(req, '/admin/v1/reconciliation', qs, res);
  }

  @Get('traces')
  @ApiOperation({ summary: 'Recent traces (summaries only, from Jaeger)' })
  async traces(@Req() req: SessionRequest, @Query() query: TracesQueryDto) {
    const traces = await this.fetchTraces(
      req,
      query.service ?? 'bff',
      query.lookback ?? '1h',
      query.limit ?? 10,
    );
    return { traces: summarizeAll(traces) };
  }

  @Get('saga-timings')
  @ApiOperation({
    summary: 'Time per transfer-saga step (from payments spans)',
  })
  async sagaTimings(
    @Req() req: SessionRequest,
    @Query() query: SagaTimingsQueryDto,
  ) {
    const limit = query.limit ?? 50;
    const lookback = query.lookback ?? '1h';
    // One query per saga operation (see SAGA_OPERATIONS), merged by trace id.
    const found = await Promise.all(
      SAGA_OPERATIONS.map((operation) =>
        this.fetchTraces(req, 'payments-service', lookback, limit, operation),
      ),
    );
    const traces = dedupeTraces(found.flat());
    return { sampledTraces: traces.length, steps: sagaTimings(traces) };
  }

  private async ledger(
    req: SessionRequest,
    path: string,
    qs: URLSearchParams,
    res: Response,
  ) {
    const query = qs.toString();
    return relay(
      await this.upstreams.ledger.request({
        method: 'GET',
        path: query ? `${path}?${query}` : path,
        token: req.accessToken,
        correlationId: correlationOf(req),
      }),
      res,
    );
  }

  /**
   * Query values come only from allow-lists / bounded integers (see the DTOs),
   * so nothing user-controlled reaches Jaeger's query string. A Jaeger failure
   * is an upstream failure (502/503/504), its body is never shown.
   */
  private async fetchTraces(
    req: SessionRequest,
    service: string,
    lookback: string,
    limit: number,
    operation?: string,
  ) {
    const params = new URLSearchParams({
      service,
      lookback,
      limit: String(limit),
      ...(operation ? { operation } : {}),
    });
    const up = await this.upstreams.jaeger.request({
      method: 'GET',
      path: `/api/traces?${params.toString()}`,
      correlationId: correlationOf(req),
    });
    if (up.status !== 200) {
      // A 4xx from Jaeger is a BFF/Jaeger mismatch, not "no traces".
      throw new BadGatewayException('trace store answered unexpectedly');
    }
    return parseTraces(up.body);
  }
}

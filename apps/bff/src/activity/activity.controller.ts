import { Controller, Get, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { correlationOf } from '../auth/auth.controller';
import { SessionGuard, SessionRequest } from '../auth/session.guard';
import {
  POLICIES,
  RateLimit,
  RateLimitGuard,
} from '../rate-limit/rate-limit.guard';
import { relay } from '../upstream/proxy';
import { Upstreams } from '../upstream/upstreams';
import { ActivityQueryDto, activityQueryString } from './activity-query.dto';

/**
 * Activity feed (notifications). The throttle added here closes the gap noted
 * in ADR 0009; the owner is the session user, there is no user parameter.
 */
@ApiTags('activity')
@ApiCookieAuth()
@Controller('activity')
@UseGuards(SessionGuard, RateLimitGuard)
@RateLimit(POLICIES.feed)
export class ActivityController {
  constructor(private readonly upstreams: Upstreams) {}

  @Get()
  @ApiOperation({
    summary: 'My activity feed (filter by type, page, catch up)',
  })
  async list(
    @Req() req: SessionRequest,
    @Query() query: ActivityQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    return relay(
      await this.upstreams.notifications.request({
        method: 'GET',
        path: `/activity${activityQueryString(query)}`,
        token: req.accessToken,
        correlationId: correlationOf(req),
      }),
      res,
    );
  }
}

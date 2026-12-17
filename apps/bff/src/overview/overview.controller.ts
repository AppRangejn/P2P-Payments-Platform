import {
  Controller,
  Get,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { correlationOf } from '../auth/auth.controller';
import { SessionGuard, SessionRequest } from '../auth/session.guard';
import { publicErrorBody } from '../upstream/proxy';
import { Upstreams } from '../upstream/upstreams';

type Section = 'wallets' | 'activity';

/**
 * Home-screen aggregate: wallets (ledger) and the latest activity
 * (notifications) fetched in parallel. A failing section is reported in
 * `degraded` and the rest is still returned (ADR 0002: partial answers, not a
 * blank page). An invalid session is never degraded: 401 stays 401.
 */
@ApiTags('overview')
@ApiCookieAuth()
@Controller('overview')
@UseGuards(SessionGuard)
export class OverviewController {
  constructor(private readonly upstreams: Upstreams) {}

  @Get()
  @ApiOperation({
    summary: 'Wallets + latest activity, with degraded sections',
  })
  async overview(@Req() req: SessionRequest) {
    const common = {
      token: req.accessToken,
      correlationId: correlationOf(req),
    };
    const [wallets, activity] = await Promise.allSettled([
      this.upstreams.ledger.request({
        method: 'GET',
        path: '/wallets',
        ...common,
      }),
      this.upstreams.notifications.request({
        method: 'GET',
        path: '/activity?limit=10',
        ...common,
      }),
    ]);

    const degraded: Section[] = [];
    const sections: Record<Section, unknown> = {
      wallets: null,
      activity: null,
    };
    const errors: Record<string, object> = {};
    for (const [name, result] of [
      ['wallets', wallets],
      ['activity', activity],
    ] as const) {
      if (result.status === 'rejected') {
        degraded.push(name);
        continue;
      }
      const up = result.value;
      if (up.status === 401) throw new UnauthorizedException();
      if (up.status >= 400) {
        degraded.push(name);
        errors[name] = publicErrorBody(up.status, up.body);
      } else {
        sections[name] = up.body;
      }
    }
    return {
      ...sections,
      degraded,
      ...(Object.keys(errors).length > 0 ? { errors } : {}),
    };
  }
}

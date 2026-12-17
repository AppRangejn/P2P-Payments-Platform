import { Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SessionGuard, SessionRequest } from '../auth/session.guard';
import {
  POLICIES,
  RateLimit,
  RateLimitGuard,
} from '../rate-limit/rate-limit.guard';
import { TicketSigner } from './ticket.signer';

@ApiTags('realtime')
@ApiCookieAuth()
@Controller('realtime')
@UseGuards(SessionGuard)
export class RealtimeController {
  private readonly url: string;

  constructor(
    private readonly signer: TicketSigner,
    config: ConfigService,
  ) {
    this.url = config.getOrThrow<string>('WS_PUBLIC_URL');
  }

  /**
   * Browsers cannot send an Authorization header on a WebSocket and a token in
   * the URL would end up in logs, so the client trades its session for a
   * 30-second, single-use ticket and sends it as the FIRST message
   * (`{type:'auth', ticket}`). A new ticket is needed after every refresh of
   * the session and every reconnect.
   */
  @Post('ticket')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit(POLICIES.ticket)
  @ApiOperation({ summary: 'Single-use ticket to open the WebSocket' })
  ticket(@Req() req: SessionRequest) {
    return { ...this.signer.issue(req.user), url: this.url };
  }
}

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  RateLimit,
  RateLimitGuard,
  POLICIES,
} from '../rate-limit/rate-limit.guard';
import { sessionRevocations } from '../observability/metrics';
import { Upstreams } from '../upstream/upstreams';
import { relay } from '../upstream/proxy';
import { UpstreamResponse } from '../upstream/upstream.client';
import { AccessTokenVerifier } from './access-token.verifier';
import {
  REFRESH_COOKIE,
  TokenPair,
  clearSessionCookies,
  parseCookies,
  setSessionCookies,
} from './cookies';
import { LoginDto, RegisterDto } from './dto/credentials.dto';
import { SessionGuard, SessionRequest } from './session.guard';

/** What the browser may know about the session; tokens are never in the body. */
export interface SessionView {
  userId: string;
  role: string;
  /** Access-token expiry, ISO 8601. The client refreshes shortly before. */
  expiresAt: string;
}

function isTokenPair(body: unknown): body is TokenPair {
  const b = body as Partial<TokenPair> | null;
  return (
    typeof b === 'object' &&
    b !== null &&
    typeof b.accessToken === 'string' &&
    typeof b.refreshToken === 'string'
  );
}

/**
 * Session endpoints (ADR 0010). Credentials go to ledger (it owns users and
 * issues tokens); the BFF turns the returned token pair into httpOnly cookies
 * so JavaScript never sees a token. Refresh rotation stays ledger's job.
 */
const JWT_SHAPE = /^[\w-]{1,2048}\.[\w-]{1,2048}\.[\w-]{1,2048}$/;

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  private readonly secure: boolean;
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly upstreams: Upstreams,
    private readonly verifier: AccessTokenVerifier,
    config: ConfigService,
  ) {
    this.secure = config.get('COOKIE_SECURE') === 'true';
  }

  @Post('register')
  @UseGuards(RateLimitGuard)
  @RateLimit(POLICIES.register)
  @ApiOperation({ summary: 'Create an account and start a session (cookies)' })
  async register(
    @Body() dto: RegisterDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionView> {
    const up = await this.upstreams.ledger.request({
      method: 'POST',
      path: '/auth/register',
      body: dto,
      correlationId: correlationOf(req),
    });
    return this.startSession(up, res, 201);
  }

  @Post('login')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit(POLICIES.login)
  @ApiOperation({ summary: 'Log in and start a session (cookies)' })
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionView> {
    const up = await this.upstreams.ledger.request({
      method: 'POST',
      path: '/auth/login',
      body: dto,
      correlationId: correlationOf(req),
    });
    return this.startSession(up, res, 200);
  }

  @Post('refresh')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit(POLICIES.refresh)
  @ApiOperation({ summary: 'Rotate the session using the refresh cookie' })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionView> {
    const refreshToken = parseCookies(req.headers.cookie)[REFRESH_COOKIE];
    if (!refreshToken) throw new UnauthorizedException();
    const up = await this.upstreams.ledger.request({
      method: 'POST',
      path: '/auth/refresh',
      body: { refreshToken },
      correlationId: correlationOf(req),
    });
    if ([400, 401, 403].includes(up.status)) {
      // A rejected refresh token (expired, rotated, replayed) ends the session.
      clearSessionCookies(res, this.secure);
      throw new UnauthorizedException();
    }
    return this.startSession(up, res, 200);
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(RateLimitGuard)
  @RateLimit(POLICIES.logout)
  @ApiOperation({
    summary: 'End the session: revoke the refresh token and clear the cookies',
  })
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const refreshToken = parseCookies(req.headers.cookie)[REFRESH_COOKIE];
    // Best effort: the browser is logged out either way (cookies cleared
    // below), but when ledger is reachable the refresh token is also revoked
    // server-side, so a copy that leaked stays useless.
    // Only something shaped like a JWT can be a refresh token: junk never
    // costs an upstream call.
    if (refreshToken && JWT_SHAPE.test(refreshToken)) {
      try {
        const up = await this.upstreams.ledger.request({
          method: 'POST',
          path: '/auth/logout',
          body: { refreshToken },
          correlationId: correlationOf(req),
          // Ledger answers 204 with no body: that is the success case.
          emptyBodyOk: true,
        });
        // A 4xx (e.g. 429) is an answer, not an exception: still not revoked.
        if (up.status >= 300) throw new Error(`ledger answered ${up.status}`);
        sessionRevocations.inc({ outcome: 'revoked' });
      } catch (e) {
        // Ledger down, breaker open, or rate-limited (429): the browser is
        // logged out anyway, but the token stays valid until it expires, so
        // make that visible (metric + log) instead of swallowing it.
        sessionRevocations.inc({ outcome: 'failed' });
        this.logger.warn(
          `refresh token not revoked upstream (${(e as Error).name})`,
        );
      }
    }
    clearSessionCookies(res, this.secure);
  }

  @Get('session')
  @UseGuards(SessionGuard)
  @ApiOperation({ summary: 'Who am I (401 when there is no valid session)' })
  session(@Req() req: SessionRequest): SessionView {
    return view(req.user);
  }

  private startSession(
    up: UpstreamResponse,
    res: Response,
    okStatus: number,
  ): SessionView {
    const body = relay(up, res); // throws the sanitized 4xx
    if (!isTokenPair(body)) {
      // Ledger answered 2xx without tokens: a contract break, not the user's fault.
      throw new UnauthorizedException();
    }
    // The token comes from ledger, but it is verified like any other before
    // it is trusted or stored.
    const user = this.verifier.verify(body.accessToken);
    setSessionCookies(res, body, this.secure);
    res.status(okStatus);
    return view(user);
  }
}

function view(user: {
  userId: string;
  role: string;
  exp: number;
}): SessionView {
  return {
    userId: user.userId,
    role: user.role,
    expiresAt: new Date(user.exp * 1000).toISOString(),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only a UUID correlation id is forwarded; anything else is dropped. */
export function correlationOf(req: Request): string | undefined {
  const id = req.headers['x-correlation-id'];
  return typeof id === 'string' && UUID.test(id) ? id : undefined;
}

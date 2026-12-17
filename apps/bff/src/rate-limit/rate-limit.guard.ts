import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash } from 'crypto';
import type { Response } from 'express';
import { rateLimited } from '../observability/metrics';
import { SessionRequest } from '../auth/session.guard';
import { RateLimitService } from './rate-limit.service';

/** What a counter is keyed by. Emails are hashed: Redis never stores them. */
export type LimitBy = 'ip' | 'user' | 'email';

export interface LimitRule {
  by: LimitBy;
  limit: number;
  windowMs: number;
}

export interface RateLimitPolicy {
  name: string;
  rules: readonly LimitRule[];
}

const MINUTE = 60_000;

/**
 * The one table of BFF limits (spec §4.3, ADR 0006). Per-client limits live
 * here because behind the BFF every backend call arrives from one address.
 */
export const POLICIES = {
  register: {
    name: 'register',
    rules: [{ by: 'ip', limit: 10, windowMs: MINUTE }],
  },
  login: {
    name: 'login',
    rules: [
      { by: 'ip', limit: 20, windowMs: MINUTE },
      // Per account: slows password guessing spread over many addresses.
      { by: 'email', limit: 10, windowMs: MINUTE },
    ],
  },
  refresh: {
    name: 'refresh',
    rules: [{ by: 'ip', limit: 30, windowMs: MINUTE }],
  },
  // Logout forwards to ledger, whose per-address bucket is shared by every
  // user behind the BFF: without a limit here an anonymous flood could exhaust
  // it and silently stop all real revocations.
  logout: {
    name: 'logout',
    rules: [{ by: 'ip', limit: 30, windowMs: MINUTE }],
  },
  createTransfer: {
    name: 'create_transfer',
    rules: [
      { by: 'user', limit: 20, windowMs: MINUTE },
      { by: 'ip', limit: 60, windowMs: MINUTE },
    ],
  },
  createSplitBill: {
    name: 'create_split_bill',
    // Each participant email is resolved upstream: keep probing cheap to stop.
    rules: [
      { by: 'user', limit: 10, windowMs: MINUTE },
      { by: 'ip', limit: 30, windowMs: MINUTE },
    ],
  },
  money: {
    name: 'money',
    rules: [{ by: 'user', limit: 30, windowMs: MINUTE }],
  },
  ticket: {
    name: 'ws_ticket',
    rules: [{ by: 'user', limit: 10, windowMs: MINUTE }],
  },
  admin: {
    name: 'admin',
    // Reconciliation rebuilds every balance: keep admin reads cheap to abuse-proof.
    rules: [{ by: 'user', limit: 30, windowMs: MINUTE }],
  },
  feed: {
    name: 'feed',
    rules: [{ by: 'user', limit: 120, windowMs: MINUTE }],
  },
} as const satisfies Record<string, RateLimitPolicy>;

const POLICY_KEY = 'rate-limit:policy';
export const RateLimit = (policy: RateLimitPolicy) =>
  SetMetadata(POLICY_KEY, policy);

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/**
 * Opt-in guard (`@UseGuards(SessionGuard, RateLimitGuard)` + `@RateLimit`).
 * It runs AFTER SessionGuard on authenticated routes, so unauthenticated junk
 * cannot burn a user's budget. A refused request is 429 + `Retry-After`; the
 * client retries later with the SAME Idempotency-Key.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: RateLimitService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Handler first, then the controller class (a class-level @RateLimit
    // applies to every route of the controller).
    const policy = this.reflector.getAllAndOverride<
      RateLimitPolicy | undefined
    >(POLICY_KEY, [context.getHandler(), context.getClass()]);
    if (!policy) return true;
    const http = context.switchToHttp();
    const req = http.getRequest<SessionRequest>();

    for (const rule of policy.rules) {
      const subject = this.subject(rule.by, req);
      if (subject === undefined) continue;
      const result = await this.limiter.hit(
        `${policy.name}:${rule.by}:${subject}`,
        rule.limit,
        rule.windowMs,
      );
      if (!result.allowed) {
        rateLimited.inc({ policy: policy.name });
        http
          .getResponse<Response>()
          .setHeader('Retry-After', String(result.retryAfterSeconds));
        throw new HttpException(
          {
            statusCode: 429,
            error: 'Too Many Requests',
            message: 'Too many requests, retry later',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
    return true;
  }

  private subject(by: LimitBy, req: SessionRequest): string | undefined {
    if (by === 'ip') return req.ip ?? 'unknown';
    if (by === 'user') return req.user?.userId;
    const email = (req.body as { email?: unknown } | undefined)?.email;
    return typeof email === 'string'
      ? digest(email.trim().toLowerCase())
      : undefined;
  }
}

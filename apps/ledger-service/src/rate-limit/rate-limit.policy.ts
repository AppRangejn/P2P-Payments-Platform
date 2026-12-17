import { applyDecorators, SetMetadata } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { createHash } from 'crypto';

/**
 * The one table of rate limits (ADR 0006, spec §4.3). Windows are in ms.
 *
 * - `ip`: the socket address (Express `trust proxy` stays off, so a client
 *   `X-Forwarded-For` header is ignored). Behind the BFF every call shares the
 *   BFF's address, so these are only generous backstops; the real per-client
 *   IP limit belongs to the BFF.
 * - `email`: the login target, case-insensitive, hashed. This is what stops
 *   password guessing from many addresses. Side effect: someone can lock a
 *   known address out of login for the window (accepted, see ADR 0006).
 * - `token`: the refresh token being revoked (hashed). Logout comes from the
 *   BFF for every user, so a per-address limit would throttle all users
 *   together and silently stop revocation under load; the address limit for
 *   logout is only a high flood backstop.
 * - `user`: the authenticated user id, so one user cannot flood money commands.
 */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const RATE_LIMITS = {
  // Address limits below are flood backstops: every call arrives from the
  // BFF's address, so the per-client limits live in the BFF (and per email /
  // per token here). A tight shared limit would let one client lock out all.
  register: { ip: { limit: 1000, ttl: HOUR } },
  login: {
    ip: { limit: 3000, ttl: MINUTE },
    email: { limit: 10, ttl: 15 * MINUTE },
  },
  refresh: {
    ip: { limit: 3000, ttl: MINUTE },
    token: { limit: 10, ttl: MINUTE },
  },
  logout: {
    ip: { limit: 3000, ttl: MINUTE },
    token: { limit: 10, ttl: MINUTE },
  },
  money: { user: { limit: 30, ttl: MINUTE } },
} as const;

export type ThrottlerName = 'ip' | 'email' | 'user' | 'token';
export const THROTTLER_NAMES: readonly ThrottlerName[] = [
  'ip',
  'email',
  'user',
  'token',
];

/** Route metadata: which named throttlers apply to a handler. */
export const RATE_LIMIT_NAMES = 'rate-limit:names';

/** Hashed so Redis keys carry no email address. */
export function emailTracker(req: Record<string, unknown>): string {
  const body = req.body as { email?: unknown } | undefined;
  const email = body?.email;
  // The guard runs before validation: a missing or non-string email shares one
  // bucket, which only ever throttles requests that would be 400 anyway.
  const normalized =
    typeof email === 'string' ? email.trim().toLowerCase().slice(0, 320) : '';
  return createHash('sha256').update(normalized).digest('hex');
}

/** Hashed: the refresh token is a credential and must not sit in Redis keys. */
export function tokenTracker(req: Record<string, unknown>): string {
  const body = req.body as { refreshToken?: unknown } | undefined;
  const token = typeof body?.refreshToken === 'string' ? body.refreshToken : '';
  return createHash('sha256').update(token).digest('hex');
}

export function userTracker(req: Record<string, unknown>): string {
  const user = req.user as { userId?: unknown } | undefined;
  return typeof user?.userId === 'string' ? user.userId : 'anonymous';
}

type Policy = Partial<Record<ThrottlerName, { limit: number; ttl: number }>>;

/**
 * Declares the limits of one route. Every throttler not named here is skipped
 * for the route (see RateLimitModule), so limits never leak onto other routes.
 */
export function RateLimit(policy: Policy): MethodDecorator & ClassDecorator {
  const options: Record<string, object> = {};
  for (const name of THROTTLER_NAMES) {
    const p = policy[name];
    if (!p) continue;
    options[name] = {
      ...p,
      ...(name === 'email' ? { getTracker: emailTracker } : {}),
      ...(name === 'user' ? { getTracker: userTracker } : {}),
      ...(name === 'token' ? { getTracker: tokenTracker } : {}),
    };
  }
  return applyDecorators(
    Throttle(options),
    SetMetadata(RATE_LIMIT_NAMES, Object.keys(options)),
  );
}

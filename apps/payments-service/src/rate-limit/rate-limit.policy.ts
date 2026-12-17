import { applyDecorators, SetMetadata } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

/**
 * The one table of rate limits (ADR 0006, spec §4.3). Windows are in ms.
 *
 * - `user`: the authenticated user id (verified token subject). Transfer
 *   creation is limited per user, so one user cannot flood the saga worker or
 *   probe recipient emails (a 422/FAILED outcome reveals whether one exists).
 *
 * Behind the BFF every call arrives from the BFF's address, so a per-address
 * limit would be meaningless here; the per-client limit belongs to the BFF.
 * A replayed `Idempotency-Key` also spends budget (the guard runs before the
 * handler); a client that gets 429 retries later with the SAME key.
 */
const MINUTE = 60_000;

export const RATE_LIMITS = {
  createTransfer: { user: { limit: 20, ttl: MINUTE } },
  // Also bounds recipient probing: every participant email is resolved in ledger.
  createSplitBill: { user: { limit: 10, ttl: MINUTE } },
} as const;

export type ThrottlerName = 'user';
export const THROTTLER_NAMES: readonly ThrottlerName[] = ['user'];

/** Route metadata: which named throttlers apply to a handler. */
export const RATE_LIMIT_NAMES = 'rate-limit:names';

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
    options[name] = { ...p, getTracker: userTracker };
  }
  return applyDecorators(
    Throttle(options),
    SetMetadata(RATE_LIMIT_NAMES, Object.keys(options)),
  );
}

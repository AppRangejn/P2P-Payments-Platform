/** Reconnect delays: exponential growth with FULL jitter, capped. */
export interface BackoffOptions {
  baseMs: number;
  capMs: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 1000, capMs: 30_000 };

/**
 * Delay before attempt `n` (1-based): uniform in [0, min(cap, base * 2^(n-1))].
 * Full jitter keeps many clients from reconnecting in lockstep after an outage.
 * `rand` is injectable so tests are deterministic.
 */
export function backoffDelay(
  attempt: number,
  opts: BackoffOptions = DEFAULT_BACKOFF,
  rand: () => number = Math.random,
): number {
  const exp = Math.min(opts.capMs, opts.baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(rand() * exp);
}

export interface BackoffPolicy {
  baseMs: number;
  capMs: number;
}

/**
 * Exponential backoff with "equal jitter": half of the delay is fixed, half is
 * random. Plain full jitter can return ~0 ms, which hammers a ledger that is
 * already struggling; the fixed half keeps a floor, the random half still
 * spreads many sagas retrying after the same outage.
 *
 * `attempt` is 1 for the first retry.
 */
export function backoffDelayMs(
  attempt: number,
  policy: BackoffPolicy,
  random: () => number = Math.random,
): number {
  const exp = Math.min(
    policy.capMs,
    policy.baseMs * 2 ** Math.min(Math.max(attempt, 1) - 1, 30),
  );
  return Math.floor(exp / 2 + random() * (exp / 2));
}

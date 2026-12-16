export interface CircuitBreakerOptions {
  /** Consecutive transport failures that open the circuit. */
  failureThreshold: number;
  /** How long the circuit stays open before one probe is allowed. */
  openMs: number;
  now?: () => number;
}

export type Acquire = { allowed: true } | { allowed: false; retryInMs: number };

/**
 * Circuit breaker for payments → ledger calls (spec §4.3).
 *
 * closed → (N consecutive failures) → open → (after openMs) → half-open:
 * exactly one probe call is let through; its success closes the circuit, its
 * failure re-opens it. While open nothing is sent, so the saga is rescheduled
 * (never lost, never blocking a worker on a dead ledger).
 *
 * Only transport-level failures (network, timeout, 5xx) are reported as
 * failures. A domain rejection (4xx with a ledger error code) proves ledger
 * is alive, so it counts as a success.
 *
 * The state is per process: with several instances each one learns the outage
 * on its own, which is acceptable because it only costs a few extra calls.
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | undefined;
  private probeInFlight = false;
  private readonly now: () => number;

  constructor(private readonly options: CircuitBreakerOptions) {
    this.now = options.now ?? Date.now;
  }

  get state(): 'closed' | 'open' | 'half-open' {
    if (this.openedAt === undefined) return 'closed';
    return this.now() - this.openedAt >= this.options.openMs
      ? 'half-open'
      : 'open';
  }

  /** Call before every request; report the result with success()/failure(). */
  acquire(): Acquire {
    if (this.openedAt === undefined) return { allowed: true };
    const elapsed = this.now() - this.openedAt;
    if (elapsed < this.options.openMs) {
      return { allowed: false, retryInMs: this.options.openMs - elapsed };
    }
    if (this.probeInFlight) {
      // Someone else is probing; ask the caller to come back shortly.
      return { allowed: false, retryInMs: Math.min(1000, this.options.openMs) };
    }
    this.probeInFlight = true;
    return { allowed: true };
  }

  success(): void {
    this.failures = 0;
    this.openedAt = undefined;
    this.probeInFlight = false;
  }

  failure(): void {
    this.probeInFlight = false;
    this.failures += 1;
    if (
      this.openedAt !== undefined ||
      this.failures >= this.options.failureThreshold
    ) {
      // A failed probe (openedAt already set) restarts the open period.
      this.openedAt = this.now();
    }
  }
}

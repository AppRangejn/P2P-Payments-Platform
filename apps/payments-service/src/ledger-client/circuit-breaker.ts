export interface CircuitBreakerOptions {
  /** Consecutive transport failures that open the circuit. */
  failureThreshold: number;
  /** How long the circuit stays open before one probe is allowed. */
  openMs: number;
  now?: () => number;
}

export type Acquire =
  { allowed: true; epoch: number } | { allowed: false; retryInMs: number };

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
 * Every state change (open, re-open, close) starts a new epoch, and acquire()
 * hands the current one to the caller. A result that comes back with an older
 * epoch (a request sent before the circuit opened, finishing during the open
 * window) is ignored: it must neither close the circuit without a probe nor
 * stretch the open period.
 *
 * The state is per process: with several instances each one learns the outage
 * on its own, which is acceptable because it only costs a few extra calls.
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | undefined;
  private probeInFlight = false;
  private epoch = 0;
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
    if (this.openedAt === undefined)
      return { allowed: true, epoch: this.epoch };
    const elapsed = this.now() - this.openedAt;
    if (elapsed < this.options.openMs) {
      return { allowed: false, retryInMs: this.options.openMs - elapsed };
    }
    if (this.probeInFlight) {
      // Someone else is probing; ask the caller to come back shortly.
      return { allowed: false, retryInMs: Math.min(1000, this.options.openMs) };
    }
    this.probeInFlight = true;
    return { allowed: true, epoch: this.epoch };
  }

  /** `epoch` from acquire(); omitted = current (tests, simple callers). */
  success(epoch: number = this.epoch): void {
    if (epoch !== this.epoch) return; // stale: sent before a state change
    // Only closing an OPEN circuit is a state change; successes while closed
    // must not invalidate other in-flight requests of the same epoch.
    if (this.openedAt !== undefined) this.epoch += 1;
    this.failures = 0;
    this.openedAt = undefined;
    this.probeInFlight = false;
  }

  failure(epoch: number = this.epoch): void {
    if (epoch !== this.epoch) return; // stale: sent before a state change
    this.probeInFlight = false;
    this.failures += 1;
    if (
      this.openedAt !== undefined ||
      this.failures >= this.options.failureThreshold
    ) {
      // A failed probe (openedAt already set) restarts the open period.
      this.epoch += 1;
      this.openedAt = this.now();
    }
  }
}

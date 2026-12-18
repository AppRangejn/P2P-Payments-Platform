import { CircuitBreaker } from '../../src/ledger-client/circuit-breaker';
import { backoffDelayMs } from '../../src/saga/backoff';
import {
  assertTransition,
  canTransition,
  InvalidTransitionError,
  isTerminal,
  publicStatus,
  TRANSFER_STATES,
} from '../../src/saga/transfer-state';

describe('transfer state machine', () => {
  it('terminal states have no way out', () => {
    for (const from of ['COMPLETED', 'FAILED'] as const) {
      for (const to of TRANSFER_STATES) {
        expect(canTransition(from, to)).toBe(false);
      }
      expect(isTerminal(from)).toBe(true);
    }
  });

  it('the happy path is allowed step by step', () => {
    const path = [
      'CREATED',
      'RISK_CHECKED',
      'RESOLVED',
      'HOLDING',
      'HELD',
      'CAPTURING',
      'COMPLETED',
    ] as const;
    for (let i = 0; i < path.length - 1; i++) {
      expect(canTransition(path[i], path[i + 1])).toBe(true);
    }
  });

  it('no step can be skipped or reversed', () => {
    expect(canTransition('CREATED', 'HOLDING')).toBe(false);
    expect(canTransition('RESOLVED', 'CAPTURING')).toBe(false);
    expect(canTransition('HELD', 'HOLDING')).toBe(false);
    expect(canTransition('CAPTURING', 'HELD')).toBe(false);
    expect(() => assertTransition('HELD', 'COMPLETED')).toThrow(
      InvalidTransitionError,
    );
  });

  it('before the hold exists FAILED is direct; after it, only via release', () => {
    for (const s of ['CREATED', 'RISK_CHECKED', 'RESOLVED'] as const) {
      expect(canTransition(s, 'FAILED')).toBe(true);
      expect(canTransition(s, 'COMPENSATING')).toBe(false);
    }
    // HELD has a hold: failing it directly would strand the money.
    expect(canTransition('HELD', 'FAILED')).toBe(false);
    expect(canTransition('HELD', 'COMPENSATING')).toBe(true);
    expect(canTransition('COMPENSATING', 'COMPLETED')).toBe(true);
  });

  it('derives the public status', () => {
    const now = new Date('2026-12-16T12:00:00Z');
    const future = new Date(now.getTime() + 5000);
    const base = { attempts: 0, nextAttemptAt: now, now };
    expect(publicStatus({ ...base, state: 'HOLDING' })).toBe('processing');
    expect(
      publicStatus({
        ...base,
        state: 'HOLDING',
        attempts: 2,
        nextAttemptAt: future,
      }),
    ).toBe('retry_pending');
    // Breaker open: no request was sent (attempts stays 0) but the saga is
    // visibly waiting for a retry.
    expect(
      publicStatus({ ...base, state: 'HOLDING', nextAttemptAt: future }),
    ).toBe('retry_pending');
    expect(publicStatus({ ...base, state: 'COMPENSATING' })).toBe(
      'compensating',
    );
    expect(publicStatus({ ...base, state: 'COMPLETED' })).toBe('completed');
    expect(
      publicStatus({
        ...base,
        state: 'FAILED',
        attempts: 3,
        nextAttemptAt: future,
      }),
    ).toBe('failed');
  });
});

describe('backoffDelayMs', () => {
  const policy = { baseMs: 1000, capMs: 30000 };

  it('grows exponentially and is capped', () => {
    expect(backoffDelayMs(1, policy, () => 0)).toBe(500);
    expect(backoffDelayMs(2, policy, () => 0)).toBe(1000);
    expect(backoffDelayMs(3, policy, () => 0)).toBe(2000);
    expect(backoffDelayMs(20, policy, () => 0.999999)).toBeLessThanOrEqual(
      30000,
    );
    expect(backoffDelayMs(1000, policy, () => 0)).toBe(15000);
  });

  it('jitter stays within [exp/2, exp] and never returns 0', () => {
    for (let attempt = 1; attempt <= 8; attempt++) {
      const exp = Math.min(30000, 1000 * 2 ** (attempt - 1));
      for (const r of [0, 0.5, 0.9999]) {
        const d = backoffDelayMs(attempt, policy, () => r);
        expect(d).toBeGreaterThanOrEqual(exp / 2);
        expect(d).toBeLessThanOrEqual(exp);
      }
    }
  });
});

describe('CircuitBreaker', () => {
  function make() {
    let t = 0;
    const breaker = new CircuitBreaker({
      failureThreshold: 3,
      openMs: 10_000,
      now: () => t,
    });
    return { breaker, advance: (ms: number) => (t += ms) };
  }

  it('opens after N consecutive failures and tells when to come back', () => {
    const { breaker, advance } = make();
    breaker.failure();
    breaker.failure();
    expect(breaker.acquire()).toMatchObject({ allowed: true });
    breaker.failure();
    expect(breaker.state).toBe('open');
    advance(4000);
    expect(breaker.acquire()).toEqual({ allowed: false, retryInMs: 6000 });
  });

  it('a success resets the failure count', () => {
    const { breaker } = make();
    breaker.failure();
    breaker.failure();
    breaker.success();
    breaker.failure();
    breaker.failure();
    expect(breaker.state).toBe('closed');
  });

  it('lets exactly one probe through after the open period', () => {
    const { breaker, advance } = make();
    for (let i = 0; i < 3; i++) breaker.failure();
    advance(10_000);
    expect(breaker.state).toBe('half-open');
    expect(breaker.acquire()).toMatchObject({ allowed: true });
    expect(breaker.acquire().allowed).toBe(false);
  });

  it('a good probe closes it, a failed probe re-opens it', () => {
    const { breaker, advance } = make();
    for (let i = 0; i < 3; i++) breaker.failure();
    advance(10_000);
    breaker.acquire();
    breaker.failure();
    expect(breaker.state).toBe('open');
    advance(10_000);
    expect(breaker.acquire()).toMatchObject({ allowed: true });
    breaker.success();
    expect(breaker.state).toBe('closed');
    expect(breaker.acquire()).toMatchObject({ allowed: true });
  });

  it('a stale success (sent before the circuit opened) cannot close it', () => {
    const { breaker, advance } = make();
    const slow = breaker.acquire();
    if (!slow.allowed) throw new Error('closed circuit must allow');
    for (let i = 0; i < 3; i++) breaker.failure();
    expect(breaker.state).toBe('open');
    breaker.success(slow.epoch);
    expect(breaker.state).toBe('open');
    advance(10_000);
    expect(breaker.state).toBe('half-open');
  });

  it('a stale failure does not stretch the open period', () => {
    const { breaker, advance } = make();
    const slow = breaker.acquire();
    if (!slow.allowed) throw new Error('closed circuit must allow');
    for (let i = 0; i < 3; i++) breaker.failure();
    advance(9_000);
    breaker.failure(slow.epoch);
    advance(1_000);
    expect(breaker.state).toBe('half-open');
  });

  it('a success while closed does not invalidate other in-flight requests', () => {
    const { breaker } = make();
    const a = breaker.acquire();
    const b = breaker.acquire();
    if (!a.allowed || !b.allowed) throw new Error('closed circuit must allow');
    breaker.success(a.epoch);
    expect(b.epoch).toBe(a.epoch);
    for (let i = 0; i < 3; i++) breaker.failure(b.epoch);
    expect(breaker.state).toBe('open');
  });
});

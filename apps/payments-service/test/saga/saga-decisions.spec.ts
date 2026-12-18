import {
  breakerOpen,
  classifyResponse,
  networkFailure,
  timeoutFailure,
} from '../../src/ledger-client/ledger-outcome';
import {
  decideCapture,
  decideConfirm,
  decideHold,
  decideRelease,
  decideResolve,
  StepContext,
} from '../../src/saga/saga-decisions';

const now = new Date('2026-12-16T12:00:00Z');
const later = new Date(now.getTime() + 60_000);
const earlier = new Date(now.getTime() - 1_000);

const ctx = (over: Partial<StepContext> = {}): StepContext => ({
  now,
  deadlineAt: later,
  attempts: 0,
  maxAttempts: 5,
  ...over,
});

const rejected = (code: string, status = 409) =>
  classifyResponse(status, { statusCode: status, error: code, message: 'x' });

describe('classifyResponse', () => {
  it('2xx is ok', () => {
    expect(classifyResponse(201, { holdId: 'h' }).kind).toBe('ok');
  });

  it('409 with a domain code is final, 409 without one is a busy lock', () => {
    expect(rejected('HOLD_EXPIRED')).toEqual({
      kind: 'rejected',
      status: 409,
      code: 'HOLD_EXPIRED',
    });
    // Nest's own conflict body has a Title Case `error`, not a domain code.
    expect(
      classifyResponse(409, {
        statusCode: 409,
        error: 'Conflict',
        message: 'Account is busy, retry the request',
      }),
    ).toEqual({ kind: 'transient', reason: 'busy' });
    expect(classifyResponse(409, 'oops')).toEqual({
      kind: 'transient',
      reason: 'busy',
    });
  });

  it.each([
    [500, 'server_error'],
    [502, 'server_error'],
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [408, 'timeout'],
    [429, 'rate_limited'],
  ])('%i is transient (%s)', (status, reason) => {
    expect(classifyResponse(status, {})).toEqual({
      kind: 'transient',
      reason,
    });
  });

  it('a 4xx without a domain code is a final rejection, never retried', () => {
    expect(
      classifyResponse(400, { error: 'Bad Request', message: ['x'] }),
    ).toEqual({ kind: 'rejected', status: 400, code: 'HTTP_400' });
  });
});

describe('decideResolve (nothing exists yet: FAILED is safe)', () => {
  it('ok advances', () => {
    expect(decideResolve(classifyResponse(200, {}), ctx())).toEqual({
      kind: 'advance',
      to: 'RESOLVED',
    });
  });
  it('any rejection hides why (no enumeration)', () => {
    expect(decideResolve(rejected('X', 404), ctx())).toEqual({
      kind: 'advance',
      to: 'FAILED',
      reason: 'recipient_unavailable',
    });
  });
  it('retries while there is time, fails at the deadline', () => {
    expect(decideResolve(timeoutFailure, ctx())).toEqual({
      kind: 'retry',
      countAttempt: true,
    });
    expect(decideResolve(timeoutFailure, ctx({ deadlineAt: earlier }))).toEqual(
      { kind: 'advance', to: 'FAILED', reason: 'deadline_exceeded' },
    );
  });

  it('an exhausted attempt budget before the deadline is reported as retries_exhausted', () => {
    expect(
      decideResolve(timeoutFailure, ctx({ attempts: 4, maxAttempts: 5 })),
    ).toEqual({ kind: 'advance', to: 'FAILED', reason: 'retries_exhausted' });
  });
});

describe('decideHold', () => {
  it('ok → HELD', () => {
    expect(decideHold(classifyResponse(201, {}), ctx())).toEqual({
      kind: 'advance',
      to: 'HELD',
    });
  });

  it.each([
    ['INSUFFICIENT_FUNDS', 400, 'insufficient_funds'],
    ['ACCOUNT_NOT_FOUND', 404, 'source_wallet_unavailable'],
    ['ACCOUNT_BLOCKED', 409, 'source_wallet_unavailable'],
    ['CURRENCY_MISMATCH', 409, 'currency_mismatch'],
    ['SOMETHING_NEW', 409, 'ledger_rejected'],
  ])(
    '%s: the hold never existed → FAILED, no release',
    (code, status, reason) => {
      expect(decideHold(rejected(code, status), ctx())).toEqual({
        kind: 'advance',
        to: 'FAILED',
        reason,
      });
    },
  );

  it('HOLD_ALREADY_EXISTS means we did create it: release it', () => {
    expect(decideHold(rejected('HOLD_ALREADY_EXISTS'), ctx())).toMatchObject({
      to: 'COMPENSATING',
    });
  });

  it('unknown outcome retries, then compensates (the hold may exist)', () => {
    expect(decideHold(networkFailure, ctx())).toEqual({
      kind: 'retry',
      countAttempt: true,
    });
    for (const [c, reason] of [
      [ctx({ deadlineAt: earlier }), 'deadline_exceeded'],
      [ctx({ attempts: 4, maxAttempts: 5 }), 'retries_exhausted'],
    ] as const) {
      expect(decideHold(networkFailure, c)).toEqual({
        kind: 'advance',
        to: 'COMPENSATING',
        reason,
      });
    }
  });

  it('an open circuit is waiting, not an attempt', () => {
    expect(
      decideHold(breakerOpen, ctx({ attempts: 4, maxAttempts: 5 })),
    ).toEqual({ kind: 'retry', countAttempt: false });
    // ...but the deadline still applies.
    expect(decideHold(breakerOpen, ctx({ deadlineAt: earlier }))).toMatchObject(
      { to: 'COMPENSATING' },
    );
  });
});

describe('decideCapture', () => {
  it('ok → COMPLETED', () => {
    expect(decideCapture(classifyResponse(200, {}), ctx())).toEqual({
      kind: 'advance',
      to: 'COMPLETED',
    });
  });

  it('HOLD_ALREADY_CAPTURED → COMPLETED (the money moved)', () => {
    expect(decideCapture(rejected('HOLD_ALREADY_CAPTURED'), ctx())).toEqual({
      kind: 'advance',
      to: 'COMPLETED',
    });
  });

  it('HOLD_NOT_ACTIVE → FAILED without release (ledger closed it)', () => {
    expect(decideCapture(rejected('HOLD_NOT_ACTIVE'), ctx())).toEqual({
      kind: 'advance',
      to: 'FAILED',
      reason: 'hold_expired',
    });
  });

  it.each([
    ['ACCOUNT_BLOCKED', 'recipient_unavailable'],
    ['ACCOUNT_NOT_FOUND', 'recipient_unavailable'],
    ['CURRENCY_MISMATCH', 'currency_mismatch'],
    ['FX_AMOUNT_MISMATCH', 'fx_mismatch'],
    ['HOLD_EXPIRED', 'hold_expired'],
    ['SOMETHING_NEW', 'ledger_rejected'],
  ])('%s → compensate (release the hold)', (code, reason) => {
    expect(decideCapture(rejected(code), ctx())).toEqual({
      kind: 'advance',
      to: 'COMPENSATING',
      reason,
    });
  });

  it('NEVER compensates or fails on an unknown outcome, even past the deadline', () => {
    const late = ctx({ deadlineAt: earlier, attempts: 99 });
    for (const outcome of [
      networkFailure,
      timeoutFailure,
      breakerOpen,
      classifyResponse(500, {}),
      classifyResponse(409, { error: 'Conflict' }),
      classifyResponse(401, {}),
    ]) {
      expect(decideCapture(outcome, late).kind).toBe('retry');
    }
  });
});

describe('decideRelease (compensation)', () => {
  const compensating = ctx({ compensationReason: 'recipient_unavailable' });

  it('ok → FAILED with the original reason', () => {
    expect(decideRelease(classifyResponse(200, {}), compensating)).toEqual({
      kind: 'advance',
      to: 'FAILED',
      reason: 'recipient_unavailable',
    });
  });

  it('the capture had committed → COMPLETED, never FAILED', () => {
    expect(
      decideRelease(rejected('HOLD_ALREADY_CAPTURED'), compensating),
    ).toEqual({ kind: 'advance', to: 'COMPLETED' });
  });

  it('hold not found → nothing to release → FAILED', () => {
    expect(
      decideRelease(rejected('HOLD_NOT_FOUND', 404), compensating),
    ).toMatchObject({ to: 'FAILED', reason: 'recipient_unavailable' });
  });

  it('place-hold answer never seen after the attempt budget → compensate as retries_exhausted', () => {
    expect(
      decideHold(timeoutFailure, ctx({ attempts: 4, maxAttempts: 5 })),
    ).toEqual({
      kind: 'advance',
      to: 'COMPENSATING',
      reason: 'retries_exhausted',
    });
  });

  it('retries_exhausted + HOLD_NOT_FOUND also waits for a slow place-hold to settle', () => {
    const lastHoldAttemptAt = new Date('2026-12-16T12:00:00Z');
    const within = {
      ...compensating,
      compensationReason: 'retries_exhausted' as const,
      lastHoldAttemptAt,
      holdSettleMs: 30_000,
      now: new Date(lastHoldAttemptAt.getTime() + 1_000),
    };
    expect(decideRelease(rejected('HOLD_NOT_FOUND', 404), within)).toEqual({
      kind: 'retry',
      countAttempt: false,
    });
  });

  it('deadline_exceeded + HOLD_NOT_FOUND waits for a slow place-hold to settle', () => {
    const lastHoldAttemptAt = new Date('2026-12-16T12:00:00Z');
    const base = {
      ...compensating,
      compensationReason: 'deadline_exceeded' as const,
      lastHoldAttemptAt,
      holdSettleMs: 30_000,
    };
    const within = {
      ...base,
      now: new Date(lastHoldAttemptAt.getTime() + 1_000),
    };
    expect(decideRelease(rejected('HOLD_NOT_FOUND', 404), within)).toEqual({
      kind: 'retry',
      countAttempt: false,
    });
    const after = {
      ...base,
      now: new Date(lastHoldAttemptAt.getTime() + 30_000),
    };
    expect(decideRelease(rejected('HOLD_NOT_FOUND', 404), after)).toMatchObject(
      {
        to: 'FAILED',
        reason: 'deadline_exceeded',
      },
    );
    // No place-hold request was ever sent: nothing can commit late.
    expect(
      decideRelease(rejected('HOLD_NOT_FOUND', 404), {
        ...within,
        lastHoldAttemptAt: null,
      }),
    ).toMatchObject({ to: 'FAILED' });
  });

  it('keeps retrying; transient failures never abandon the hold', () => {
    const late = ctx({ deadlineAt: earlier, attempts: 99 });
    expect(decideRelease(networkFailure, late).kind).toBe('retry');
    expect(decideRelease(rejected('WHAT'), late).kind).toBe('retry');
  });
});

describe('decideConfirm', () => {
  it('stale quote → compensate', () => {
    expect(
      decideConfirm({ now, deadlineAt: later, quoteExpiresAt: earlier }),
    ).toEqual({ kind: 'advance', to: 'COMPENSATING', reason: 'quote_expired' });
  });
  it('past the deadline → compensate', () => {
    expect(
      decideConfirm({ now, deadlineAt: earlier, quoteExpiresAt: later }),
    ).toMatchObject({ to: 'COMPENSATING', reason: 'deadline_exceeded' });
  });
  it('same-currency (no quote) or fresh quote → capture', () => {
    expect(
      decideConfirm({ now, deadlineAt: later, quoteExpiresAt: null }),
    ).toEqual({ kind: 'advance', to: 'CAPTURING' });
    expect(
      decideConfirm({ now, deadlineAt: later, quoteExpiresAt: later }),
    ).toEqual({ kind: 'advance', to: 'CAPTURING' });
  });
});

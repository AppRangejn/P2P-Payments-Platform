import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import { validateEnv } from '../../src/config/env.validation';
import { LedgerOutcome } from '../../src/ledger-client/ledger-outcome';
import { SagaExecutor } from '../../src/saga/saga-executor';
import {
  SagaTransfer,
  StepRecord,
  Transition,
} from '../../src/saga/transfer-repository';

/**
 * Executor with a scripted ledger and an in-memory repository: one test per
 * row of the compensation table (ADR 0004). The decision rules themselves are
 * covered in saga-decisions.spec; here we check the wiring: what is sent to
 * ledger, what is persisted, which failure code the client may see.
 */
const base = {
  DATABASE_HOST: 'db',
  DATABASE_USER: 'u',
  DATABASE_PASSWORD: 'p',
  DATABASE_NAME: 'n',
  LEDGER_SERVICE_URL: 'http://ledger:3001',
  JWT_ACCESS_PUBLIC_KEY_FILES: 'x',
  SERVICE_TOKEN_PRIVATE_KEY_FILE: 'y',
  OUTBOX_RELAY_INTERVAL_MS: '0', // relay off: no broker in unit tests
  RATE_LIMIT_ENABLED: 'false', // no Redis in unit tests
};

const ok = (body: unknown = {}): LedgerOutcome => ({
  kind: 'ok',
  status: 200,
  body,
});
const rejected = (code: string): LedgerOutcome => ({
  kind: 'rejected',
  status: 409,
  code,
});
const transient = (
  reason: 'timeout' | 'server_error' | 'breaker_open' = 'timeout',
  retryInMs?: number,
): LedgerOutcome => ({ kind: 'transient', reason, retryInMs });

interface Applied {
  transition: Transition;
  step: StepRecord | undefined;
}

function setup(env: Record<string, unknown> = {}) {
  const values = { ...validateEnv({ ...base, ...env }) } as Record<
    string,
    unknown
  >;
  const config = { getOrThrow: (k: string) => values[k] } as ConfigService;
  const applied: Applied[] = [];
  const repo = {
    apply: jest.fn(
      async (
        cur: SagaTransfer,
        transition: Transition,
        step: StepRecord | undefined,
      ) => {
        applied.push({ transition, step });
        return { ...cur, state: transition.to, version: cur.version + 1 };
      },
    ),
  };
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const script: Record<string, LedgerOutcome> = {};
  const ledgerOp =
    (op: string) =>
    async (...args: unknown[]) => {
      calls.push({ op, args });
      return script[op] ?? ok();
    };
  const ledger = {
    resolveByEmail: ledgerOp('resolve'),
    placeHold: ledgerOp('hold'),
    captureHold: ledgerOp('capture'),
    releaseHold: ledgerOp('release'),
  };
  const executor = new SagaExecutor(config, repo as never, ledger as never);
  return { executor, applied, calls, script };
}

const ID = '11111111-1111-4111-8111-111111111111';
const FROM = '22222222-2222-4222-8222-222222222222';
const TO = '33333333-3333-4333-8333-333333333333';
const BOB = '66666666-6666-4666-8666-666666666666';
const OWNER = '44444444-4444-4444-8444-444444444444';

function transfer(over: Partial<SagaTransfer> = {}): SagaTransfer {
  const now = Date.now();
  return {
    id: ID,
    owner_id: OWNER,
    idempotency_key: 'k',
    request_hash: 'h',
    correlation_id: '55555555-5555-4555-8555-555555555555',
    from_wallet_id: FROM,
    to_identifier: 'bob@example.com',
    amount_minor: '5000',
    currency: 'USD',
    to_currency: 'USD',
    credit_minor: null,
    fx_rate: null,
    state: 'CREATED',
    failure_reason: null,
    attempts: 0,
    next_attempt_at: new Date(now),
    deadline_at: new Date(now + 120_000),
    created_at: new Date(now),
    updated_at: new Date(now),
    recipient_user_id: null,
    recipient_account_id: null,
    quote_expires_at: null,
    hold_expires_seconds: 900,
    version: 0,
    locked_until: new Date(now + 30_000),
    ...over,
  } as SagaTransfer;
}

const cross = {
  to_currency: 'UAH',
  credit_minor: '206250',
  fx_rate: '41.25',
  recipient_account_id: TO,
  recipient_user_id: BOB,
} as const;

describe('SagaExecutor: before any money moves', () => {
  it('risk ok → RISK_CHECKED', async () => {
    const { executor, applied } = setup();
    await executor.runStep(transfer());
    expect(applied[0].transition).toMatchObject({
      to: 'RISK_CHECKED',
      attempts: 0,
      keepLease: true,
    });
    expect(applied[0].step).toMatchObject({
      step: 'risk_check',
      outcome: 'ok',
    });
  });

  it('risk over the cap → FAILED, no compensation, no ledger call', async () => {
    const { executor, applied, calls } = setup({
      RISK_MAX_TRANSFER_MINOR: '4999',
    });
    await executor.runStep(transfer());
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'risk_limit_exceeded',
      keepLease: false,
    });
    expect(calls).toEqual([]);
  });

  it('blocked recipient → FAILED as recipient_unavailable', async () => {
    const { executor, applied } = setup({
      RISK_BLOCKED_RECIPIENTS: 'bob@example.com',
    });
    await executor.runStep(transfer());
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'recipient_unavailable',
    });
  });

  it('blocklist ignores case (Bad@X.com is the blocked bad@x.com)', async () => {
    const { executor, applied } = setup({
      RISK_BLOCKED_RECIPIENTS: 'Bob@Example.com',
    });
    await executor.runStep(transfer({ to_identifier: 'BOB@example.COM' }));
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'recipient_unavailable',
    });
  });

  it('resolve ok (same currency) stores the recipient, no quote', async () => {
    const { executor, applied, calls, script } = setup();
    script.resolve = ok({ accountId: TO, ownerId: BOB });
    await executor.runStep(transfer({ state: 'RISK_CHECKED' }));
    expect(calls[0].args.slice(0, 2)).toEqual(['bob@example.com', 'USD']);
    expect(applied[0].transition).toMatchObject({
      to: 'RESOLVED',
      patch: {
        recipientUserId: BOB,
        recipientAccountId: TO,
        creditMinor: null,
        fxRate: null,
        quoteExpiresAt: null,
      },
    });
  });

  it('resolve ok (cross currency) resolves in the TARGET currency and prices with ledger’s rule', async () => {
    const { executor, applied, calls, script } = setup();
    script.resolve = ok({ accountId: TO, ownerId: BOB });
    await executor.runStep(
      transfer({ state: 'RISK_CHECKED', to_currency: 'UAH' }),
    );
    expect(calls[0].args.slice(0, 2)).toEqual(['bob@example.com', 'UAH']);
    expect(applied[0].transition.patch).toMatchObject({
      creditMinor: 206250n,
      fxRate: '41.25',
    });
    expect(applied[0].transition.patch?.quoteExpiresAt).toBeInstanceOf(Date);
  });

  it('unsupported FX pair → FAILED quote_unavailable without calling ledger', async () => {
    const { executor, applied, calls } = setup({ FX_RATES: 'USD/EUR=0.92' });
    await executor.runStep(
      transfer({ state: 'RISK_CHECKED', to_currency: 'UAH' }),
    );
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'quote_unavailable',
    });
    expect(calls).toEqual([]);
  });

  it('unknown recipient → FAILED recipient_unavailable (same as blocked)', async () => {
    const { executor, applied, script } = setup();
    script.resolve = { kind: 'rejected', status: 404, code: 'HTTP_404' };
    await executor.runStep(transfer({ state: 'RISK_CHECKED' }));
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'recipient_unavailable',
    });
  });

  it('paying into the very same account fails before any hold', async () => {
    const { executor, applied, script } = setup();
    script.resolve = ok({ accountId: FROM, ownerId: OWNER });
    await executor.runStep(transfer({ state: 'RISK_CHECKED' }));
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'recipient_unavailable',
    });
    expect(applied[0].transition.patch).toBeUndefined();
  });

  it('a resolve answer with non-UUID ids is retried, not written to uuid columns', async () => {
    const { executor, applied, script } = setup();
    script.resolve = ok({ accountId: 'not-a-uuid', ownerId: 'u2' });
    await executor.runStep(transfer({ state: 'RISK_CHECKED' }));
    expect(applied[0].transition).toMatchObject({
      to: 'RISK_CHECKED',
      attempts: 1,
    });
  });

  it('an unreadable 2xx on resolve is retried, not trusted', async () => {
    const { executor, applied, script } = setup();
    script.resolve = ok({ nope: true });
    await executor.runStep(transfer({ state: 'RISK_CHECKED' }));
    expect(applied[0].transition).toMatchObject({
      to: 'RISK_CHECKED',
      attempts: 1,
      keepLease: false,
    });
  });

  it('resolve keeps failing past the attempt budget → FAILED deadline_exceeded', async () => {
    const { executor, applied, script } = setup({ SAGA_MAX_ATTEMPTS: '3' });
    script.resolve = transient('server_error');
    await executor.runStep(transfer({ state: 'RISK_CHECKED', attempts: 2 }));
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'deadline_exceeded',
    });
  });

  it('RESOLVED → HOLDING is persisted before any hold request, fixing the hold lifetime', async () => {
    const { executor, applied, calls } = setup({ HOLD_EXPIRES_SECONDS: '900' });
    await executor.runStep(transfer({ state: 'RESOLVED' }));
    expect(applied[0].transition.to).toBe('HOLDING');
    expect(applied[0].transition.holdExpiresSeconds).toBe(900);
    expect(calls).toEqual([]);
  });

  it('RESOLVED past the deadline → FAILED (nothing was held)', async () => {
    const { executor, applied } = setup();
    await executor.runStep(
      transfer({ state: 'RESOLVED', deadline_at: new Date(Date.now() - 1) }),
    );
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'deadline_exceeded',
    });
  });
});

describe('SagaExecutor: HOLDING', () => {
  it('places a deterministic hold with its own key and the STORED expiry', async () => {
    // Env says 900 but the row fixed 600 when the saga began: a retry after a
    // config change must repeat the exact request ledger hashed.
    const { executor, applied, calls } = setup({ HOLD_EXPIRES_SECONDS: '900' });
    await executor.runStep(
      transfer({ state: 'HOLDING', hold_expires_seconds: 600 }),
    );
    expect(calls[0].op).toBe('hold');
    expect(calls[0].args[0]).toEqual({
      holdId: ID,
      accountId: FROM,
      amount: '50.00',
      currency: 'USD',
      expiresInSeconds: 600,
      reference: `transfer:${ID}`,
    });
    expect(calls[0].args[1]).toBe(`transfer:${ID}:hold`);
    expect(applied[0].transition.to).toBe('HELD');
  });

  it.each([
    ['INSUFFICIENT_FUNDS', 'insufficient_funds'],
    ['ACCOUNT_NOT_FOUND', 'source_wallet_unavailable'],
    ['ACCOUNT_BLOCKED', 'source_wallet_unavailable'],
  ])(
    'definite rejection %s → FAILED %s, nothing to release',
    async (code, reason) => {
      const { executor, applied, script } = setup();
      script.hold = rejected(code);
      await executor.runStep(transfer({ state: 'HOLDING' }));
      expect(applied[0].transition).toMatchObject({ to: 'FAILED', reason });
    },
  );

  it('unknown outcome before the deadline → retry the same hold', async () => {
    const { executor, applied, script } = setup();
    script.hold = transient('timeout');
    await executor.runStep(transfer({ state: 'HOLDING' }));
    expect(applied[0].transition).toMatchObject({
      to: 'HOLDING',
      attempts: 1,
      keepLease: false,
    });
    expect(applied[0].transition.delayMs).toBeGreaterThan(0);
  });

  it('unknown outcome past the deadline → COMPENSATING (the hold may exist)', async () => {
    const { executor, applied, script } = setup();
    script.hold = transient('timeout');
    await executor.runStep(
      transfer({ state: 'HOLDING', deadline_at: new Date(Date.now() - 1) }),
    );
    expect(applied[0].transition).toMatchObject({
      to: 'COMPENSATING',
      reason: 'deadline_exceeded',
    });
  });

  it('breaker open: nothing sent, attempts do not grow, waits for the probe', async () => {
    const { executor, applied, script } = setup();
    script.hold = transient('breaker_open', 4000);
    await executor.runStep(transfer({ state: 'HOLDING', attempts: 1 }));
    expect(applied[0].transition).toMatchObject({
      to: 'HOLDING',
      attempts: 1,
    });
    expect(applied[0].transition.delayMs).toBeGreaterThanOrEqual(4000);
  });
});

describe('SagaExecutor: confirm', () => {
  it('HELD → CAPTURING', async () => {
    const { executor, applied } = setup();
    await executor.runStep(transfer({ state: 'HELD' }));
    expect(applied[0].transition.to).toBe('CAPTURING');
  });

  it('stale quote → COMPENSATING quote_expired (release the hold)', async () => {
    const { executor, applied } = setup();
    await executor.runStep(
      transfer({
        state: 'HELD',
        ...cross,
        quote_expires_at: new Date(Date.now() - 1),
      }),
    );
    expect(applied[0].transition).toMatchObject({
      to: 'COMPENSATING',
      reason: 'quote_expired',
    });
  });

  it('overrun deadline → COMPENSATING deadline_exceeded', async () => {
    const { executor, applied } = setup();
    await executor.runStep(
      transfer({ state: 'HELD', deadline_at: new Date(Date.now() - 1) }),
    );
    expect(applied[0].transition).toMatchObject({
      to: 'COMPENSATING',
      reason: 'deadline_exceeded',
    });
  });
});

describe('SagaExecutor: CAPTURING', () => {
  it('same currency: only the recipient account is sent', async () => {
    const { executor, applied, calls } = setup();
    await executor.runStep(
      transfer({ state: 'CAPTURING', recipient_account_id: TO }),
    );
    expect(calls[0].args[0]).toBe(ID);
    expect(calls[0].args[1]).toEqual({ toAccountId: TO });
    expect(calls[0].args[2]).toBe(`transfer:${ID}:capture`);
    expect(applied[0].transition.to).toBe('COMPLETED');
  });

  it('cross currency: credit and fx come from the persisted quote', async () => {
    const { executor, calls } = setup();
    await executor.runStep(transfer({ state: 'CAPTURING', ...cross }));
    expect(calls[0].args[1]).toEqual({
      toAccountId: TO,
      credit: { amount: '2062.50', currency: 'UAH' },
      fx: { rate: '41.25', quoteId: ID },
    });
  });

  it('every retry sends the identical body (same key, same request)', async () => {
    const { executor, calls, script } = setup();
    script.capture = transient('timeout');
    const t = transfer({ state: 'CAPTURING', ...cross });
    await executor.runStep(t);
    await executor.runStep({ ...t, attempts: 7 });
    expect(calls[0].args).toEqual(calls[1].args);
  });

  it('unknown outcome never releases or fails, however late or often', async () => {
    const { executor, applied, script } = setup();
    script.capture = transient('timeout');
    await executor.runStep(
      transfer({
        state: 'CAPTURING',
        recipient_account_id: TO,
        attempts: 500,
        deadline_at: new Date(Date.now() - 3_600_000),
      }),
    );
    expect(applied[0].transition).toMatchObject({
      to: 'CAPTURING',
      attempts: 501,
      keepLease: false,
    });
  });

  it('HOLD_ALREADY_CAPTURED → COMPLETED (never compensate a settled transfer)', async () => {
    const { executor, applied, script } = setup();
    script.capture = rejected('HOLD_ALREADY_CAPTURED');
    await executor.runStep(
      transfer({ state: 'CAPTURING', recipient_account_id: TO }),
    );
    expect(applied[0].transition).toMatchObject({
      to: 'COMPLETED',
      reason: null,
    });
  });

  it('HOLD_NOT_ACTIVE → FAILED hold_expired without a release', async () => {
    const { executor, applied, calls, script } = setup();
    script.capture = rejected('HOLD_NOT_ACTIVE');
    await executor.runStep(
      transfer({ state: 'CAPTURING', recipient_account_id: TO }),
    );
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'hold_expired',
    });
    expect(calls.map((c) => c.op)).toEqual(['capture']);
  });

  it.each([
    ['ACCOUNT_BLOCKED', 'recipient_unavailable'],
    ['CURRENCY_MISMATCH', 'currency_mismatch'],
    ['FX_AMOUNT_MISMATCH', 'fx_mismatch'],
    ['HOLD_EXPIRED', 'hold_expired'],
    ['SOMETHING_NEW', 'ledger_rejected'],
  ])(
    'rejection %s → COMPENSATING %s (release the hold)',
    async (code, reason) => {
      const { executor, applied, script } = setup();
      script.capture = rejected(code);
      await executor.runStep(
        transfer({ state: 'CAPTURING', recipient_account_id: TO }),
      );
      expect(applied[0].transition).toMatchObject({
        to: 'COMPENSATING',
        reason,
      });
    },
  );

  it('the step record carries our code, never ledger’s', async () => {
    const { executor, applied, script } = setup();
    script.capture = rejected('FX_AMOUNT_MISMATCH');
    await executor.runStep(
      transfer({ state: 'CAPTURING', recipient_account_id: TO }),
    );
    expect(applied[0].step?.errorCode).toBe('fx_mismatch');
  });

  it('a CAPTURING row without a recipient is inconsistent: release the hold, do not hang', async () => {
    const { executor, applied, calls } = setup();
    await executor.runStep(transfer({ state: 'CAPTURING' }));
    expect(applied[0].transition).toMatchObject({
      to: 'COMPENSATING',
      reason: 'internal_error',
    });
    expect(calls).toEqual([]);
  });

  it('a cross-currency CAPTURING row without a quote is compensated too', async () => {
    const { executor, applied } = setup();
    await executor.runStep(
      transfer({
        state: 'CAPTURING',
        to_currency: 'UAH',
        recipient_account_id: TO,
      }),
    );
    expect(applied[0].transition.to).toBe('COMPENSATING');
  });

  it('a HOLDING row without a stored lifetime is compensated, no ledger call', async () => {
    const { executor, applied, calls } = setup();
    await executor.runStep(
      transfer({ state: 'HOLDING', hold_expires_seconds: null }),
    );
    expect(applied[0].transition.to).toBe('COMPENSATING');
    expect(calls).toEqual([]);
  });
});

describe('SagaExecutor: COMPENSATING', () => {
  const comp = (over: Partial<SagaTransfer> = {}) =>
    transfer({
      state: 'COMPENSATING',
      failure_reason: 'recipient_unavailable',
      ...over,
    });

  it('release ok → FAILED with the reason stored when compensation began', async () => {
    const { executor, applied, calls } = setup();
    await executor.runStep(comp());
    expect(calls[0].args.slice(0, 3)).toEqual([
      ID,
      'saga_compensation',
      `transfer:${ID}:release`,
    ]);
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'recipient_unavailable',
      keepLease: false,
    });
  });

  it('a deadline compensation is released as saga_timeout', async () => {
    const { executor, calls } = setup();
    await executor.runStep(comp({ failure_reason: 'deadline_exceeded' }));
    expect(calls[0].args[1]).toBe('saga_timeout');
  });

  it('release learns the capture committed → COMPLETED, failure reason cleared', async () => {
    const { executor, applied, script } = setup();
    script.release = rejected('HOLD_ALREADY_CAPTURED');
    await executor.runStep(comp());
    expect(applied[0].transition).toMatchObject({
      to: 'COMPLETED',
      reason: null,
    });
  });

  it('hold never existed (HOLD_NOT_FOUND) → FAILED, nothing to undo', async () => {
    const { executor, applied, script } = setup();
    script.release = rejected('HOLD_NOT_FOUND');
    await executor.runStep(
      comp({
        failure_reason: 'deadline_exceeded',
        deadline_at: new Date(Date.now() - 3_600_000),
      }),
    );
    expect(applied[0].transition).toMatchObject({
      to: 'FAILED',
      reason: 'deadline_exceeded',
    });
  });

  it('HOLD_NOT_FOUND right after a deadline give-up keeps COMPENSATING (slow place-hold may still commit)', async () => {
    const { executor, applied, script } = setup();
    script.release = rejected('HOLD_NOT_FOUND');
    await executor.runStep(
      comp({
        failure_reason: 'deadline_exceeded',
        deadline_at: new Date(Date.now() - 1),
      }),
    );
    expect(applied[0].transition).toMatchObject({ to: 'COMPENSATING' });
  });

  it('transient release failure is retried (idempotent), never abandoned', async () => {
    const { executor, applied, script } = setup();
    script.release = transient('server_error');
    await executor.runStep(comp({ attempts: 99 }));
    expect(applied[0].transition).toMatchObject({
      to: 'COMPENSATING',
      attempts: 100,
      keepLease: false,
    });
  });
});

describe('SagaExecutor: stuck sagas', () => {
  it('past SAGA_MAX_AGE retries slowly instead of hammering ledger', async () => {
    const { executor, applied, script } = setup({ SAGA_MAX_AGE_SECONDS: '60' });
    script.capture = transient('timeout');
    await executor.runStep(
      transfer({
        state: 'CAPTURING',
        recipient_account_id: TO,
        created_at: new Date(Date.now() - 120_000),
      }),
    );
    expect(applied[0].transition.delayMs).toBe(300_000);
  });

  it('a lost optimistic race drops the result', async () => {
    const { executor } = setup();
    // apply() returning undefined = another worker already moved the row.
    (executor as unknown as { repo: { apply: jest.Mock } }).repo.apply =
      jest.fn(async () => undefined);
    await expect(executor.runStep(transfer())).resolves.toBeUndefined();
  });
});

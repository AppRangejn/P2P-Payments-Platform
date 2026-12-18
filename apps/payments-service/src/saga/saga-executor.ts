import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FxQuoteProvider, StaticRateProvider } from '../fx/fx';
import {
  LedgerCallContext,
  LedgerClient,
} from '../ledger-client/ledger-client';
import { LedgerOutcome } from '../ledger-client/ledger-outcome';
import { formatMinor } from '../money/money';
import { RiskPolicy, assessRisk } from '../risk/risk';
import { backoffDelayMs } from './backoff';
import {
  Decision,
  StepContext,
  decideCapture,
  decideConfirm,
  decideHold,
  decideRelease,
  decideResolve,
} from './saga-decisions';
import {
  SagaTransfer,
  StepRecord,
  Transition,
  TransferRepository,
} from './transfer-repository';
import { isTerminal } from './transfer-state';
import { sagaStepDuration, transfersFinished } from '../observability/metrics';
import { withSpan } from '../observability/trace-context';

/** Builds the risk policy from env strings (also used by tests). */
export function riskPolicyFromEnv(cfg: {
  RISK_MAX_TRANSFER_MINOR: string;
  RISK_BLOCKED_RECIPIENTS: string;
}): RiskPolicy {
  return {
    maxTransferMinor: BigInt(cfg.RISK_MAX_TRANSFER_MINOR),
    blockedRecipients: new Set(
      cfg.RISK_BLOCKED_RECIPIENTS.split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  };
}

/** "USD/UAH=41.25,UAH/USD=0.0242" → { "USD/UAH": "41.25", ... } */
export function parseFxRates(raw: string): Record<string, string> {
  const rates: Record<string, string> = {};
  for (const part of raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [pair, rate] = part.split('=');
    rates[pair] = rate;
  }
  return rates;
}

type QuotePatch = Pick<
  NonNullable<Transition['patch']>,
  'creditMinor' | 'fxRate' | 'quoteExpiresAt'
>;

export interface ExecutorSettings {
  maxAttempts: number;
  maxAgeSeconds: number;
  holdExpiresSeconds: number;
  leaseSeconds: number;
  backoff: { baseMs: number; capMs: number };
  /** Retry cadence of a saga older than maxAge (stuck, needs a human). */
  stuckRetryMs: number;
}

/**
 * Runs ONE saga step for a claimed transfer and persists the result.
 *
 * Contract with the worker: `runStep` performs at most one side effect, then
 * writes the transition (state + audit + event) in one transaction. If the
 * process dies between the effect and the write, the row still shows the
 * state that was persisted BEFORE the effect, and the retry repeats the same
 * ledger call with the same Idempotency-Key: ledger replays the stored
 * result, so there is exactly one effect (invariant 5).
 *
 * Returns the updated row, or undefined when this worker lost the race (its
 * result is dropped; the winner's state stands).
 */
@Injectable()
export class SagaExecutor {
  private readonly logger = new Logger(SagaExecutor.name);
  private readonly settings: ExecutorSettings;
  private readonly risk: RiskPolicy;
  private readonly fx: FxQuoteProvider;

  constructor(
    config: ConfigService,
    private readonly repo: TransferRepository,
    private readonly ledger: LedgerClient,
  ) {
    this.settings = {
      maxAttempts: config.getOrThrow<number>('SAGA_MAX_ATTEMPTS'),
      maxAgeSeconds: config.getOrThrow<number>('SAGA_MAX_AGE_SECONDS'),
      holdExpiresSeconds: config.getOrThrow<number>('HOLD_EXPIRES_SECONDS'),
      leaseSeconds: config.getOrThrow<number>('WORKER_LEASE_SECONDS'),
      backoff: { baseMs: 500, capMs: 30000 },
      stuckRetryMs: 300000,
    };
    this.risk = riskPolicyFromEnv({
      RISK_MAX_TRANSFER_MINOR: config.getOrThrow('RISK_MAX_TRANSFER_MINOR'),
      RISK_BLOCKED_RECIPIENTS: config.getOrThrow('RISK_BLOCKED_RECIPIENTS'),
    });
    this.fx = new StaticRateProvider(
      parseFxRates(config.getOrThrow<string>('FX_RATES')),
      config.getOrThrow<number>('FX_QUOTE_TTL_SECONDS'),
    );
  }

  async runStep(t: SagaTransfer): Promise<SagaTransfer | undefined> {
    // One span per step attempt, parented on the creating request's trace
    // (stored traceparent), so the whole saga reads as one trace in Jaeger.
    return withSpan(
      `saga.${t.state}`,
      t.traceparent,
      {
        'transfer.id': t.id,
        'transfer.state': t.state,
        'transfer.attempt': t.attempts + 1,
        'correlation.id': t.correlation_id,
      },
      () => this.dispatch(t),
    );
  }

  private async dispatch(t: SagaTransfer): Promise<SagaTransfer | undefined> {
    switch (t.state) {
      case 'CREATED':
        return this.riskCheck(t);
      case 'RISK_CHECKED':
        return this.resolveRecipient(t);
      case 'RESOLVED':
        return this.startHolding(t);
      case 'HOLDING':
        return this.placeHold(t);
      case 'HELD':
        return this.confirm(t);
      case 'CAPTURING':
        return this.capture(t);
      case 'COMPENSATING':
        return this.release(t);
      default:
        // Terminal rows are never claimed; a stray one is simply left alone.
        return undefined;
    }
  }

  // ── local steps (no ledger call) ─────────────────────────────────────

  private async riskCheck(t: SagaTransfer) {
    const started = new Date();
    const verdict = assessRisk(this.risk, {
      amountMinor: BigInt(t.amount_minor),
      toIdentifier: t.to_identifier,
    });
    const decision: Decision = verdict.ok
      ? { kind: 'advance', to: 'RISK_CHECKED' }
      : { kind: 'advance', to: 'FAILED', reason: verdict.reason };
    return this.persist(t, 'risk_check', started, undefined, decision);
  }

  /** RESOLVED → HOLDING: persisted BEFORE the hold request may be sent. */
  private async startHolding(t: SagaTransfer) {
    const now = new Date();
    if (now.getTime() >= t.deadline_at.getTime()) {
      // Nothing exists in ledger yet: giving up here is free.
      return this.persist(t, undefined, now, undefined, {
        kind: 'advance',
        to: 'FAILED',
        reason: 'deadline_exceeded',
      });
    }
    // Fix the hold lifetime now: it is part of the request ledger hashes, so
    // a retry after a config change must still send the same value.
    return this.persist(
      t,
      undefined,
      now,
      undefined,
      { kind: 'advance', to: 'HOLDING' },
      undefined,
      this.settings.holdExpiresSeconds,
    );
  }

  private async confirm(t: SagaTransfer) {
    const started = new Date();
    const decision = decideConfirm({
      now: started,
      deadlineAt: t.deadline_at,
      quoteExpiresAt: t.quote_expires_at,
    });
    return this.persist(t, 'confirm', started, undefined, decision);
  }

  // ── ledger steps ──────────────────────────────────────────────────────

  private async resolveRecipient(t: SagaTransfer) {
    const started = new Date();

    // Price first (local, nothing to undo). Same currency: no quote.
    let patch: QuotePatch = {
      creditMinor: null,
      fxRate: null,
      quoteExpiresAt: null,
    };
    if (t.currency !== t.to_currency) {
      const quote = this.fx.quote(
        t.currency,
        t.to_currency,
        BigInt(t.amount_minor),
        started,
        t.id,
      );
      if (!quote) {
        return this.persist(t, 'resolve_recipient', started, undefined, {
          kind: 'advance',
          to: 'FAILED',
          reason: 'quote_unavailable',
        });
      }
      patch = {
        creditMinor: quote.creditMinor,
        fxRate: quote.rate,
        quoteExpiresAt: quote.expiresAt,
      };
    }

    const outcome = await this.ledger.resolveByEmail(
      t.to_identifier,
      t.to_currency,
      this.callContext(t),
    );
    const account = outcome.kind === 'ok' ? parseAccount(outcome.body) : null;
    // A 2xx we cannot read is not an answer: treat as unknown and retry.
    const effective: LedgerOutcome =
      outcome.kind === 'ok' && !account
        ? { kind: 'transient', reason: 'server_error' }
        : outcome;

    let decision = decideResolve(effective, this.stepContext(t, started));
    const resolved =
      account && decision.kind === 'advance' && decision.to === 'RESOLVED';
    if (resolved && account.accountId === t.from_wallet_id) {
      // Paying yourself into the very same account can never settle (ledger
      // answers SAME_ACCOUNT at capture); fail before holding any money.
      decision = {
        kind: 'advance',
        to: 'FAILED',
        reason: 'recipient_unavailable',
      };
    }
    return this.persist(
      t,
      'resolve_recipient',
      started,
      effective,
      decision,
      resolved && decision.kind === 'advance' && decision.to === 'RESOLVED'
        ? {
            recipientUserId: account.ownerId,
            recipientAccountId: account.accountId,
            ...patch,
          }
        : undefined,
    );
  }

  private async placeHold(t: SagaTransfer) {
    const started = new Date();
    if (t.hold_expires_seconds === null) {
      // HOLDING is only entered through startHolding, which sets it.
      return this.inconsistent(t, started, 'HOLDING without a hold lifetime');
    }
    const outcome = await this.ledger.placeHold(
      {
        holdId: t.id, // deterministic: a retry targets the same hold
        accountId: t.from_wallet_id,
        amount: formatMinor(BigInt(t.amount_minor), t.currency),
        currency: t.currency,
        expiresInSeconds: t.hold_expires_seconds,
        reference: `transfer:${t.id}`,
      },
      `transfer:${t.id}:hold`,
      this.callContext(t),
    );
    return this.persist(
      t,
      'place_hold',
      started,
      outcome,
      decideHold(outcome, this.stepContext(t, started)),
    );
  }

  private async capture(t: SagaTransfer) {
    const started = new Date();
    const cross = t.currency !== t.to_currency;
    if (
      !t.recipient_account_id ||
      (cross && (t.credit_minor === null || t.fx_rate === null))
    ) {
      // Cannot happen (RESOLVED sets both). The hold exists and nothing was
      // sent, so release it instead of leaving the saga non-terminal.
      return this.inconsistent(t, started, 'CAPTURING without recipient/quote');
    }
    // The request must be identical on every retry (the same key with a
    // different body is a 422): everything here comes from persisted columns.
    const outcome = await this.ledger.captureHold(
      t.id,
      cross
        ? {
            toAccountId: t.recipient_account_id,
            credit: {
              amount: formatMinor(
                BigInt(t.credit_minor as string),
                t.to_currency,
              ),
              currency: t.to_currency,
            },
            fx: { rate: t.fx_rate as string, quoteId: t.id },
          }
        : { toAccountId: t.recipient_account_id },
      `transfer:${t.id}:capture`,
      this.callContext(t),
    );
    return this.persist(
      t,
      'capture',
      started,
      outcome,
      decideCapture(outcome, this.stepContext(t, started)),
    );
  }

  private async release(t: SagaTransfer) {
    const started = new Date();
    const reason = t.failure_reason ?? 'internal_error';
    // Only a give-up on an unseen place-hold answer can race a late commit.
    const lastHoldAttemptAt =
      reason === 'deadline_exceeded'
        ? await this.repo.lastStepFinishedAt(t.id, 'place_hold')
        : null;
    const outcome = await this.ledger.releaseHold(
      t.id,
      reason === 'deadline_exceeded' ? 'saga_timeout' : 'saga_compensation',
      `transfer:${t.id}:release`,
      this.callContext(t),
    );
    return this.persist(
      t,
      'release',
      started,
      outcome,
      decideRelease(outcome, {
        ...this.stepContext(t, started),
        compensationReason: reason,
        lastHoldAttemptAt,
        holdSettleMs: this.settings.leaseSeconds * 1000,
      }),
    );
  }

  /**
   * Persisted data contradicts the state machine (a bug or manual edit).
   * Never guess: log it and compensate (HOLDING: the hold may exist, so
   * release; it is idempotent and HOLD_NOT_FOUND ends it).
   */
  private inconsistent(t: SagaTransfer, started: Date, what: string) {
    this.logger.error(`transfer ${t.id}: inconsistent row (${what})`);
    return this.persist(t, undefined, started, undefined, {
      kind: 'advance',
      to: 'COMPENSATING',
      reason: 'internal_error',
    });
  }

  // ── persistence of a decision ─────────────────────────────────────────

  private callContext(t: SagaTransfer): LedgerCallContext {
    return { ownerId: t.owner_id, correlationId: t.correlation_id };
  }

  private stepContext(t: SagaTransfer, now: Date): StepContext {
    return {
      now,
      deadlineAt: t.deadline_at,
      attempts: t.attempts,
      maxAttempts: this.settings.maxAttempts,
    };
  }

  private async persist(
    t: SagaTransfer,
    stepName: string | undefined,
    startedAt: Date,
    outcome: LedgerOutcome | undefined,
    decision: Decision,
    patch?: Transition['patch'],
    holdExpiresSeconds?: number,
  ): Promise<SagaTransfer | undefined> {
    const finishedAt = new Date();
    const transition = this.toTransition(
      t,
      decision,
      outcome,
      finishedAt,
      patch,
    );
    if (holdExpiresSeconds !== undefined) {
      transition.holdExpiresSeconds = holdExpiresSeconds;
    }
    const step: StepRecord | undefined = stepName
      ? {
          step: stepName,
          attempt: t.attempts + 1,
          outcome: stepOutcome(outcome, decision),
          errorCode: errorCodeOf(outcome, decision),
          startedAt,
          finishedAt,
        }
      : undefined;
    const next = await this.repo.apply(
      t,
      transition,
      step,
      this.settings.leaseSeconds,
    );
    if (!next) {
      this.logger.warn(
        `transfer ${t.id}: lost the race at ${t.state} (version ${t.version}); result dropped`,
      );
    } else {
      // Only committed transitions are counted: a dropped result is not an
      // outcome (the winner's write is).
      if (step) {
        sagaStepDuration.observe(
          { step: step.step, outcome: step.outcome },
          (finishedAt.getTime() - startedAt.getTime()) / 1000,
        );
      }
      if (isTerminal(next.state)) transfersFinished.inc({ state: next.state });
    }
    return next;
  }

  private toTransition(
    t: SagaTransfer,
    decision: Decision,
    outcome: LedgerOutcome | undefined,
    now: Date,
    patch?: Transition['patch'],
  ): Transition {
    if (decision.kind === 'advance') {
      const to = decision.to;
      return {
        to,
        // COMPLETED clears a reason set when compensation began (the release
        // learned the capture had committed after all).
        reason: to === 'COMPLETED' ? null : decision.reason,
        attempts: 0,
        delayMs: 0,
        keepLease: !isTerminal(to),
        patch,
      };
    }
    const attempts = t.attempts + (decision.countAttempt ? 1 : 0);
    const stuck =
      now.getTime() - t.created_at.getTime() >
      this.settings.maxAgeSeconds * 1000;
    if (stuck) {
      // Accepted gap (ADR 0004): ledger unreachable past SAGA_MAX_AGE. We do
      // not guess; we keep asking slowly and shout.
      this.logger.error(
        `saga_stuck transfer=${t.id} state=${t.state} attempts=${attempts}`,
      );
    }
    const breakerWait =
      outcome?.kind === 'transient' && outcome.reason === 'breaker_open'
        ? (outcome.retryInMs ?? 1000)
        : undefined;
    let delayMs: number;
    if (stuck) delayMs = this.settings.stuckRetryMs;
    else if (breakerWait !== undefined) {
      // Jitter so many sagas do not stampede the half-open probe.
      delayMs = breakerWait + Math.random() * 500;
    } else {
      delayMs = backoffDelayMs(Math.max(attempts, 1), this.settings.backoff);
    }
    return { to: t.state, attempts, delayMs, keepLease: false };
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseAccount(
  body: unknown,
): { accountId: string; ownerId: string } | null {
  if (typeof body !== 'object' || body === null) return null;
  const { accountId, ownerId } = body as Record<string, unknown>;
  // Ids go into uuid columns: anything else would make every write throw.
  return typeof accountId === 'string' &&
    typeof ownerId === 'string' &&
    UUID.test(accountId) &&
    UUID.test(ownerId)
    ? { accountId, ownerId }
    : null;
}

function stepOutcome(
  outcome: LedgerOutcome | undefined,
  decision: Decision,
): StepRecord['outcome'] {
  if (!outcome) {
    return decision.kind === 'advance' && decision.to === 'FAILED'
      ? 'rejected'
      : 'ok';
  }
  return outcome.kind;
}

/** Only our own vocabulary reaches the status API (no ledger codes). */
function errorCodeOf(
  outcome: LedgerOutcome | undefined,
  decision: Decision,
): string | null {
  if (decision.kind === 'advance') return decision.reason ?? null;
  return outcome?.kind === 'transient'
    ? outcome.reason
    : 'unexpected_rejection';
}

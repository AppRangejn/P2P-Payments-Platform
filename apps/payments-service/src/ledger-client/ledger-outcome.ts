/**
 * What a call to ledger's internal API told us, reduced to the three cases the
 * saga cares about (ADR 0004):
 *
 * - `ok`        the command took effect (or replayed its stored success);
 * - `rejected`  a definite business "no": ledger rolled the command back, no
 *               effect exists, retrying the same command cannot help;
 * - `transient` we do NOT know what happened (network, timeout, 5xx, busy
 *               account...). The command may or may not have committed, so
 *               the saga retries it with the same Idempotency-Key and never
 *               treats it as a failure.
 */
export type TransientReason =
  | 'network'
  | 'timeout'
  | 'server_error'
  | 'busy'
  | 'rate_limited'
  | 'unauthorized'
  | 'breaker_open';

export type LedgerOutcome =
  | { kind: 'ok'; status: number; body: unknown }
  | { kind: 'rejected'; status: number; code: string }
  | { kind: 'transient'; reason: TransientReason; retryInMs?: number };

/**
 * Ledger domain codes are UPPER_SNAKE_CASE (`HOLD_EXPIRED`). Nest's own
 * exceptions carry a Title Case `error` ("Conflict", "Bad Request"), which
 * must NOT be mistaken for a domain code: a 409 "Account is busy, retry" is
 * transient, while a 409 `HOLD_EXPIRED` is final. Classifying by status alone
 * would either retry final answers forever or fail sagas on a busy lock.
 */
const DOMAIN_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

export function domainCodeOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const error = (body as { error?: unknown }).error;
  return typeof error === 'string' && DOMAIN_CODE.test(error)
    ? error
    : undefined;
}

export function classifyResponse(status: number, body: unknown): LedgerOutcome {
  if (status >= 200 && status < 300) return { kind: 'ok', status, body };
  if (status >= 500) return { kind: 'transient', reason: 'server_error' };
  // Our credentials/clock are wrong: not an answer about the money. Retry and
  // alert; guessing "rejected" here would fail (or compensate) healthy sagas.
  if (status === 401 || status === 403) {
    return { kind: 'transient', reason: 'unauthorized' };
  }
  if (status === 408) return { kind: 'transient', reason: 'timeout' };
  if (status === 429) return { kind: 'transient', reason: 'rate_limited' };
  const code = domainCodeOf(body);
  if (status === 409 && code === undefined) {
    // "Account is busy" / "Concurrent update, retry the request".
    return { kind: 'transient', reason: 'busy' };
  }
  return { kind: 'rejected', status, code: code ?? `HTTP_${status}` };
}

export const networkFailure: LedgerOutcome = {
  kind: 'transient',
  reason: 'network',
};
export const timeoutFailure: LedgerOutcome = {
  kind: 'transient',
  reason: 'timeout',
};
export const breakerOpen: LedgerOutcome = {
  kind: 'transient',
  reason: 'breaker_open',
};
/** Breaker refusal that also says when the next probe is allowed. */
export const breakerOpenFor = (retryInMs: number): LedgerOutcome => ({
  kind: 'transient',
  reason: 'breaker_open',
  retryInMs,
});

/** Only these prove ledger is unhealthy; the breaker ignores the rest. */
export function isTransportFailure(outcome: LedgerOutcome): boolean {
  return (
    outcome.kind === 'transient' &&
    outcome.reason !== 'busy' &&
    outcome.reason !== 'rate_limited' &&
    outcome.reason !== 'breaker_open'
  );
}

/**
 * Idempotency-Key lifecycle for one money action (transfer form).
 *
 * Rules (invariant 5): the key is created at the FIRST submit and reused for
 * every retry of the same request until the attempt reaches a definite
 * outcome. A network error / 5xx means the outcome is UNKNOWN (the server may
 * have created the transfer), so a retry must carry the same key and the
 * server then returns the original result instead of a second transfer. A
 * new key is only issued after a definite outcome, or when the user changed
 * the request (a different body must never reuse a key: the server would
 * reject it as a conflict).
 */
export class IdempotentAttempt {
  private key: string | null = null;
  private fingerprint: string | null = null;

  constructor(private readonly newKey: () => string = () => crypto.randomUUID()) {}

  /** Key for this request body; reused while an unresolved attempt exists. */
  begin(fingerprint: string): string {
    if (this.key === null || this.fingerprint !== fingerprint) {
      this.key = this.newKey();
      this.fingerprint = fingerprint;
    }
    return this.key;
  }

  /** A definite outcome (accepted or rejected): the next submit is a new action. */
  settle(): void {
    this.key = null;
    this.fingerprint = null;
  }

  get pending(): boolean {
    return this.key !== null;
  }
}

/** Outcome classes: only these statuses are "unknown, retry with the same key". */
export function isUnknownOutcome(status: number | null): boolean {
  return status === null || status === 502 || status === 503 || status === 504 || status === 408;
}

/**
 * Risk / limit rules of the first saga step (spec §4.2: "limit/fraud").
 * Pure and config-driven so the policy is unit-testable; the daily limit
 * needs the transfer history and is a documented follow-up.
 */
export interface RiskPolicy {
  /** Max single transfer in minor units of the transfer currency; 0 = none. */
  maxTransferMinor: bigint;
  /** Recipient emails that can never receive; stored lower-cased. */
  blockedRecipients: ReadonlySet<string>;
}

export type RiskVerdict =
  | { ok: true }
  | { ok: false; reason: 'risk_limit_exceeded' | 'recipient_unavailable' };

export function assessRisk(
  policy: RiskPolicy,
  transfer: { amountMinor: bigint; toIdentifier: string },
): RiskVerdict {
  if (
    policy.maxTransferMinor > 0n &&
    transfer.amountMinor > policy.maxTransferMinor
  ) {
    return { ok: false, reason: 'risk_limit_exceeded' };
  }
  // Same code as "unknown user": the sender must not learn who is blocked.
  // Case-insensitive: blocking more than ledger would match is the safe side.
  if (policy.blockedRecipients.has(transfer.toIdentifier.toLowerCase())) {
    return { ok: false, reason: 'recipient_unavailable' };
  }
  return { ok: true };
}

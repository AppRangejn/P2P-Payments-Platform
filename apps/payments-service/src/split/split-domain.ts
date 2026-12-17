import { requestHash } from '../common/idempotency';
import { Currency } from '../money/currencies';
import { MAX_OPERATION_MINOR, parseAmount } from '../money/money';

/**
 * Pure Split Bill rules (spec §4.2): share maths, request canonical form and
 * status aggregation. No I/O, so every rule is unit-tested without a database.
 */

export const MAX_PARTICIPANTS = 20;

export const BILL_STATUSES = ['PENDING', 'PARTIALLY_PAID', 'SETTLED'] as const;
export type BillStatus = (typeof BILL_STATUSES)[number];

export const SHARE_STATUSES = ['UNPAID', 'PAID'] as const;
export type ShareStatus = (typeof SHARE_STATUSES)[number];

/** Raised for requests that are well-formed JSON but break a bill rule. */
export class SplitRuleError extends Error {}

/**
 * Equal split with ONE documented rounding rule: base = total / n and the
 * remainder r = total % n is handed out as +1 minor unit to the first r
 * participants in the order given. The shares therefore always sum to
 * exactly `total` (invariant 4: no money appears or vanishes).
 */
export function equalShares(totalMinor: bigint, count: number): bigint[] {
  if (!Number.isInteger(count) || count < 1 || count > MAX_PARTICIPANTS) {
    throw new SplitRuleError(`participants must be 1-${MAX_PARTICIPANTS}`);
  }
  const n = BigInt(count);
  const base = totalMinor / n;
  const remainder = Number(totalMinor % n);
  const shares = Array.from({ length: count }, (_, i) =>
    i < remainder ? base + 1n : base,
  );
  if (shares.some((s) => s <= 0n)) {
    throw new SplitRuleError('total is too small to give everyone a share');
  }
  return shares;
}

/** Bill status is a pure function of how many shares are paid. */
export function billStatus(paid: number, total: number): BillStatus {
  if (total < 1 || paid < 0 || paid > total) {
    throw new SplitRuleError('inconsistent share counts');
  }
  if (paid === 0) return 'PENDING';
  return paid === total ? 'SETTLED' : 'PARTIALLY_PAID';
}

export interface ParticipantInput {
  email: string;
  amount?: string;
}

export interface SplitBillInput {
  currency: Currency;
  total?: string;
  title?: string;
  /** ISO-8601 instant. */
  dueAt?: string;
  participants: ParticipantInput[];
}

export interface CanonicalShare {
  /** Trimmed, case preserved as typed (ledger lower-cases emails when it resolves them). */
  email: string;
  amountMinor: bigint;
}

export interface CanonicalBill {
  currency: Currency;
  totalMinor: bigint;
  title: string | null;
  dueAt: Date | null;
  shares: CanonicalShare[];
}

/**
 * Validates a request and fixes its canonical form: parsed minor units, the
 * shares already computed. `initiatorEmail` is excluded from participants.
 * Equal mode: no participant has `amount` and `total` is required. Custom
 * mode: every participant has `amount`; `total` is optional but must equal
 * the sum when given. Mixing the modes is refused.
 */
export function canonicalizeBill(
  input: SplitBillInput,
  initiatorEmail: string,
): CanonicalBill {
  const list = input.participants;
  if (list.length < 1 || list.length > MAX_PARTICIPANTS) {
    throw new SplitRuleError(`participants must be 1-${MAX_PARTICIPANTS}`);
  }
  const seen = new Set<string>();
  const self = initiatorEmail.trim().toLowerCase();
  for (const p of list) {
    const key = p.email.trim().toLowerCase();
    if (key === self) {
      throw new SplitRuleError('the initiator cannot be a participant');
    }
    if (seen.has(key)) throw new SplitRuleError('duplicate participant');
    seen.add(key);
  }

  const withAmount = list.filter((p) => p.amount !== undefined).length;
  if (withAmount !== 0 && withAmount !== list.length) {
    throw new SplitRuleError(
      'give an amount for every participant or for none',
    );
  }

  let totalMinor: bigint;
  let amounts: bigint[];
  if (withAmount === 0) {
    if (input.total === undefined) {
      throw new SplitRuleError('total is required for an equal split');
    }
    totalMinor = parseAmount(input.total, input.currency);
    amounts = equalShares(totalMinor, list.length);
  } else {
    amounts = list.map((p) => parseAmount(p.amount, input.currency));
    totalMinor = amounts.reduce((a, b) => a + b, 0n);
    if (totalMinor > MAX_OPERATION_MINOR) {
      throw new SplitRuleError('total exceeds the per-operation limit');
    }
    if (
      input.total !== undefined &&
      parseAmount(input.total, input.currency) !== totalMinor
    ) {
      throw new SplitRuleError('shares do not add up to the total');
    }
  }

  let dueAt: Date | null = null;
  if (input.dueAt !== undefined) {
    dueAt = new Date(input.dueAt);
    if (Number.isNaN(dueAt.getTime())) {
      throw new SplitRuleError('dueAt is not a valid date');
    }
  }

  return {
    currency: input.currency,
    totalMinor,
    title: input.title?.trim() || null,
    dueAt,
    shares: list.map((p, i) => ({
      email: p.email.trim(),
      amountMinor: amounts[i],
    })),
  };
}

/**
 * A NEW bill must fall due in the future. Kept out of `canonicalizeBill` on
 * purpose: a retry of an already-created bill (same key) after `dueAt` has
 * passed must replay the stored bill, so the service checks this only when no
 * bill exists for the key yet.
 */
export function assertDueInFuture(bill: CanonicalBill, now: Date): void {
  if (bill.dueAt && bill.dueAt.getTime() <= now.getTime()) {
    throw new SplitRuleError('dueAt must be in the future');
  }
}

/** Hash over parsed values: "10" and "10.00" are the same request. */
export function hashBill(b: CanonicalBill): string {
  return requestHash([
    'split.create.v1',
    b.currency,
    b.totalMinor.toString(),
    b.title ?? '',
    b.dueAt ? b.dueAt.toISOString() : '',
    ...b.shares.flatMap((s) => [
      s.email.toLowerCase(),
      s.amountMinor.toString(),
    ]),
  ]);
}

import { majorToMinor, minorToMajor, validateAmount } from './money';

export type BillStatus = 'PENDING' | 'PARTIALLY_PAID' | 'SETTLED';
/** payments stores UNPAID | PAID; "overdue" is derived from dueAt. */
export type ShareStatus = 'UNPAID' | 'PAID' | string;

export interface ShareView {
  id: string;
  participantEmail: string;
  amount: string;
  currency: string;
  status: ShareStatus;
  paidAt: string | null;
  transferId: string | null;
}

export interface BillView {
  id: string;
  role: 'initiator' | 'participant';
  initiatorEmail: string;
  currency: string;
  total: string;
  paid: string;
  title: string | null;
  dueAt: string | null;
  status: BillStatus | string;
  participantCount: number;
  paidCount: number;
  createdAt: string;
  shares: ShareView[];
}

export interface BillPage {
  items: BillView[];
  nextCursor: string | null;
}

export const MAX_PARTICIPANTS = 20;
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^\S+@\S+\.\S+$/;

export interface ParticipantInput {
  email: string;
  amount: string;
}

export interface BillDraft {
  currency: string;
  title: string;
  dueAt: string;
  mode: 'equal' | 'custom';
  total: string;
  participants: ParticipantInput[];
}

/**
 * Client-side checks only (payments re-validates everything). Returns an error
 * message or the request body. Custom shares: every participant has an amount.
 */
export function buildBillBody(
  d: BillDraft,
): { error: string } | { body: Record<string, unknown> } {
  const rows = d.participants.map((p) => ({
    email: p.email.trim(),
    amount: p.amount.trim(),
  }));
  if (rows.length === 0) return { error: 'Додайте хоча б одного учасника' };
  if (rows.length > MAX_PARTICIPANTS)
    return { error: `Не більше ${MAX_PARTICIPANTS} учасників` };
  for (const r of rows)
    if (!EMAIL_RE.test(r.email))
      return { error: `Некоректний email: ${r.email || '(порожньо)'}` };
  const lower = rows.map((r) => r.email.toLowerCase());
  if (new Set(lower).size !== lower.length)
    return { error: 'Email учасників мають бути різні' };

  const body: Record<string, unknown> = { currency: d.currency };
  if (d.title.trim()) body.title = d.title.trim();
  if (d.dueAt) {
    const t = new Date(d.dueAt);
    if (Number.isNaN(t.getTime())) return { error: 'Некоректний строк оплати' };
    if (t.getTime() <= Date.now())
      return { error: 'Строк оплати має бути в майбутньому' };
    body.dueAt = t.toISOString();
  }
  if (d.mode === 'equal') {
    const err = validateAmount(d.total, d.currency);
    if (err) return { error: err };
    body.total = d.total.trim();
    body.participants = rows.map((r) => ({ email: r.email }));
  } else {
    for (const r of rows) {
      const err = validateAmount(r.amount, d.currency);
      if (err) return { error: `${r.email}: ${err}` };
    }
    body.participants = rows.map((r) => ({ email: r.email, amount: r.amount }));
  }
  return { body };
}

/** Sum of custom shares as a major-unit string (BigInt, no float math). */
export function customTotal(
  rows: ParticipantInput[],
  currency: string,
): string | null {
  let sum = 0n;
  for (const r of rows) {
    if (validateAmount(r.amount, currency) !== null) return null;
    sum += majorToMinor(r.amount, currency);
  }
  return minorToMajor(sum.toString(), currency);
}

const BILL_STATUS_LABEL: Record<string, string> = {
  PENDING: 'Очікує оплати',
  PARTIALLY_PAID: 'Частково сплачено',
  SETTLED: 'Закрито',
};
const SHARE_STATUS_LABEL: Record<string, string> = {
  UNPAID: 'Не сплачено',
  PAID: 'Сплачено',
};
export const billStatusLabel = (s: string) => BILL_STATUS_LABEL[s] ?? s;
export const shareStatusLabel = (s: string) => SHARE_STATUS_LABEL[s] ?? s;

/** True when the bill has a due date in the past and the share is still unpaid. */
export function isOverdue(
  share: ShareView,
  dueAt: string | null,
  now = Date.now(),
): boolean {
  return (
    share.status === 'UNPAID' &&
    dueAt !== null &&
    new Date(dueAt).getTime() < now
  );
}

import { Currency } from '../money/currencies';
import { formatMinor } from '../money/money';
import { BillStatus, ShareStatus } from './split-domain';

export interface BillRow {
  id: string;
  initiator_id: string;
  initiator_email: string;
  idempotency_key: string;
  request_hash: string;
  currency: Currency;
  total_minor: string;
  title: string | null;
  due_at: Date | null;
  status: BillStatus;
  created_at: Date;
}

export interface ShareRow {
  id: string;
  bill_id: string;
  participant_user_id: string;
  participant_email: string;
  amount_minor: string;
  status: ShareStatus;
  paid_at: Date | null;
  /** Non-failed transfer paying this share, if any (joined). */
  transfer_id: string | null;
}

export interface ShareView {
  id: string;
  /** Initiator sees every participant; a participant only their own. */
  participantEmail: string;
  amount: string;
  currency: Currency;
  status: ShareStatus;
  paidAt: string | null;
  /** The live or completed transfer for this share. */
  transferId: string | null;
}

export interface BillView {
  id: string;
  role: 'initiator' | 'participant';
  initiatorEmail: string;
  currency: Currency;
  total: string;
  paid: string;
  title: string | null;
  dueAt: string | null;
  status: BillStatus;
  participantCount: number;
  paidCount: number;
  createdAt: string;
  shares: ShareView[];
}

/**
 * Visibility rule (ADR 0013): the initiator sees all shares; a participant
 * sees the bill and ONLY their own share, so one participant cannot learn
 * who else owes what (or their email). Aggregates are shown to both.
 */
export function toBillView(
  bill: BillRow,
  shares: ShareRow[],
  viewerId: string,
): BillView {
  const isInitiator = bill.initiator_id === viewerId;
  const paid = shares
    .filter((s) => s.status === 'PAID')
    .reduce((sum, s) => sum + BigInt(s.amount_minor), 0n);
  const visible = isInitiator
    ? shares
    : shares.filter((s) => s.participant_user_id === viewerId);
  return {
    id: bill.id,
    role: isInitiator ? 'initiator' : 'participant',
    initiatorEmail: bill.initiator_email,
    currency: bill.currency,
    total: formatMinor(BigInt(bill.total_minor), bill.currency),
    paid: formatMinor(paid, bill.currency),
    title: bill.title,
    dueAt: bill.due_at ? bill.due_at.toISOString() : null,
    status: bill.status,
    participantCount: shares.length,
    paidCount: shares.filter((s) => s.status === 'PAID').length,
    createdAt: bill.created_at.toISOString(),
    shares: visible.map((s) => ({
      id: s.id,
      participantEmail: s.participant_email,
      amount: formatMinor(BigInt(s.amount_minor), bill.currency),
      currency: bill.currency,
      status: s.status,
      paidAt: s.paid_at ? s.paid_at.toISOString() : null,
      transferId: s.transfer_id,
    })),
  };
}

/**
 * Server -> client WebSocket messages (notifications-service live-message.ts).
 * Everything from the socket is input: it is parsed against a whitelist and
 * anything unknown or malformed is dropped, never thrown into the UI.
 */

export const ACTIVITY_TYPES = [
  'transfer.created',
  'transfer.completed',
  'transfer.failed',
  'transfer.received',
  'split.requested',
  'split.paid',
  'split.settled',
  'split.overdue',
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

export interface ActivityItem {
  id: string;
  type: ActivityType;
  /** Null for bill-level events (split.*) that are not tied to one transfer. */
  transferId: string | null;
  /** Set for split.* events. */
  billId: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export interface TransferStatusMsg {
  type: 'transfer.status';
  transferId: string;
  state: string;
  terminal: boolean;
  amount: string;
  currency: string;
  credit: { amount: string; currency: string } | null;
  reason: string | null;
  occurredAt: string;
}

export interface BalanceChangedMsg {
  type: 'balance.changed';
  accountId: string;
  currency: string;
  postedMinor: string;
  heldMinor: string;
  availableMinor: string;
  streamVersion: number;
}

export type ServerMessage =
  | { type: 'ready'; lastActivityId: string }
  | { type: 'pong' }
  | { type: 'activity'; item: ActivityItem }
  | TransferStatusMsg
  | BalanceChangedMsg;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && v.length <= 2048;
const MINOR_RE = /^-?\d{1,24}$/;
const ID_RE = /^\d{1,18}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseActivityItem(v: unknown): ActivityItem | null {
  if (!isObj(v)) return null;
  if (!str(v.id) || !ID_RE.test(v.id)) return null;
  if (!ACTIVITY_TYPES.includes(v.type as ActivityType)) return null;
  const transferId = v.transferId == null ? null : v.transferId;
  const billId = v.billId == null ? null : v.billId;
  if (transferId !== null && !str(transferId)) return null;
  if (billId !== null && (!str(billId) || !UUID_RE.test(billId))) return null;
  if (transferId === null && billId === null) return null;
  if (!str(v.occurredAt) || !isObj(v.payload)) return null;
  return {
    id: v.id,
    type: v.type as ActivityType,
    transferId,
    billId,
    payload: v.payload,
    occurredAt: v.occurredAt,
  };
}

export function parseServerMessage(raw: unknown): ServerMessage | null {
  let m: unknown = raw;
  if (typeof raw === 'string') {
    if (raw.length > 64 * 1024) return null;
    try {
      m = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isObj(m)) return null;
  switch (m.type) {
    case 'ready':
      return str(m.lastActivityId) && ID_RE.test(m.lastActivityId)
        ? { type: 'ready', lastActivityId: m.lastActivityId }
        : null;
    case 'pong':
      return { type: 'pong' };
    case 'activity': {
      const item = parseActivityItem(m.item);
      return item ? { type: 'activity', item } : null;
    }
    case 'transfer.status': {
      const credit = m.credit;
      const creditOk =
        credit === null ||
        (isObj(credit) && str(credit.amount) && str(credit.currency));
      if (
        !str(m.transferId) || !str(m.state) || typeof m.terminal !== 'boolean' ||
        !str(m.amount) || !str(m.currency) || !creditOk ||
        !(m.reason === null || str(m.reason)) || !str(m.occurredAt)
      ) {
        return null;
      }
      return {
        type: 'transfer.status',
        transferId: m.transferId,
        state: m.state,
        terminal: m.terminal,
        amount: m.amount,
        currency: m.currency,
        credit: credit === null ? null : { amount: (credit as { amount: string }).amount, currency: (credit as { currency: string }).currency },
        reason: m.reason as string | null,
        occurredAt: m.occurredAt,
      };
    }
    case 'balance.changed':
      if (
        !str(m.accountId) || !str(m.currency) ||
        !str(m.postedMinor) || !MINOR_RE.test(m.postedMinor) ||
        !str(m.heldMinor) || !MINOR_RE.test(m.heldMinor) ||
        !str(m.availableMinor) || !MINOR_RE.test(m.availableMinor) ||
        typeof m.streamVersion !== 'number' || !Number.isSafeInteger(m.streamVersion)
      ) {
        return null;
      }
      return {
        type: 'balance.changed',
        accountId: m.accountId,
        currency: m.currency,
        postedMinor: m.postedMinor,
        heldMinor: m.heldMinor,
        availableMinor: m.availableMinor,
        streamVersion: m.streamVersion,
      };
    default:
      return null;
  }
}

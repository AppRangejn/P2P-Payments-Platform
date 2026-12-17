import { Money, TransferState } from './payloads';

/** Feed types stored in `activity_items` (also the REST `type` filter). */
export const ACTIVITY_TYPES = [
  'transfer.created',
  'transfer.completed',
  'transfer.failed',
  'transfer.received',
] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

/** A feed row as sent to clients (REST and WebSocket). `id` is the cursor. */
export interface ActivityItemView {
  /** bigserial as a decimal string (never a JS number). */
  id: string;
  type: ActivityType;
  transferId: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

/** What the client receives live. Money is decimal strings + currency. */
export type LiveMessage =
  | { type: 'activity'; item: ActivityItemView }
  | {
      type: 'transfer.status';
      transferId: string;
      state: TransferState;
      terminal: boolean;
      amount: string;
      currency: string;
      credit: Money | null;
      reason: string | null;
      occurredAt: string;
    }
  | {
      type: 'balance.changed';
      accountId: string;
      currency: string;
      postedMinor: string;
      heldMinor: string;
      availableMinor: string;
      /** Clients drop updates older than the last version they applied. */
      streamVersion: number;
    };

/** A live message and the only user who may receive it. */
export interface Targeted {
  userId: string;
  message: LiveMessage;
}

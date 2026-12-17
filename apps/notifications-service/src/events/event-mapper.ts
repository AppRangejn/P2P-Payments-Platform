import { EventEnvelope } from './envelope';
import { ActivityType, Targeted } from './live-message';
import {
  parseBalanceChanged,
  parseSplitBillCreated,
  parseSplitBillSettled,
  parseSplitSharePaid,
  parseSplitShareOverdue,
  parseTransferCreated,
  parseTransferStatus,
  requireSchemaVersion,
} from './payloads';

/** A feed row to insert (the database assigns `id`). */
export interface NewActivityItem {
  userId: string;
  type: ActivityType;
  /** Exactly one of transferId / billId is set (database CHECK). */
  transferId?: string;
  billId?: string;
  payload: Record<string, unknown>;
}

/**
 * What one event means for this service. Pure: no I/O, so the whole mapping
 * table is unit-tested without a broker or a database.
 *
 * - `ignored`: a type we do not know (producers may add types; ignoring is
 *   forward compatible) or a known type on the wrong topic.
 * - `live`: only pushed (saga progress, balance changes): high volume, and the
 *   truth lives in payments/ledger, so nothing is stored and no dedupe row is
 *   needed (a repeated push is harmless: clients apply by version/state).
 * - `feed`: rows to store (in the dedupe transaction) plus extra live pushes.
 *   The stored rows are pushed too, with their database ids, after commit.
 */
export type Mapped =
  | { kind: 'ignored' }
  | { kind: 'live'; live: Targeted[] }
  | { kind: 'feed'; rows: NewActivityItem[]; live: Targeted[] };

/** Which configured topic carries which event contract. */
export interface TopicRoles {
  payments: string;
  ledger: string;
}

export function mapEvent(
  roles: TopicRoles,
  topic: string,
  env: EventEnvelope,
): Mapped {
  if (topic === roles.payments) return mapPayments(env);
  if (topic === roles.ledger) return mapLedger(env);
  return { kind: 'ignored' };
}

function mapPayments(env: EventEnvelope): Mapped {
  switch (env.type) {
    case 'TransferCreated': {
      requireSchemaVersion(env.schemaVersion);
      const p = parseTransferCreated(env.payload);
      return {
        kind: 'feed',
        rows: [
          {
            userId: p.ownerId,
            type: 'transfer.created',
            transferId: p.transferId,
            payload: {
              amount: p.amount,
              currency: p.currency,
              toCurrency: p.toCurrency,
            },
          },
        ],
        live: [
          {
            userId: p.ownerId,
            message: {
              type: 'transfer.status',
              transferId: p.transferId,
              state: 'CREATED',
              terminal: false,
              amount: p.amount,
              currency: p.currency,
              credit: null,
              reason: null,
              occurredAt: env.occurredAt,
            },
          },
        ],
      };
    }
    case 'TransferStatusChanged':
    case 'TransferCompleted':
    case 'TransferFailed': {
      requireSchemaVersion(env.schemaVersion);
      const p = parseTransferStatus(env.payload);
      // Only the sender follows the saga; the recipient learns of the result.
      const live: Targeted[] = [
        {
          userId: p.ownerId,
          message: {
            type: 'transfer.status',
            transferId: p.transferId,
            state: p.state,
            terminal: p.terminal,
            amount: p.amount,
            currency: p.currency,
            credit: p.credit,
            reason: p.reason,
            occurredAt: env.occurredAt,
          },
        },
      ];
      const rows: NewActivityItem[] = [];
      if (env.type === 'TransferCompleted') {
        rows.push({
          userId: p.ownerId,
          type: 'transfer.completed',
          transferId: p.transferId,
          payload: {
            amount: p.amount,
            currency: p.currency,
            credit: p.credit,
          },
        });
        // A transfer to oneself does not need a second "received" entry.
        if (p.recipientUserId !== null && p.recipientUserId !== p.ownerId) {
          rows.push({
            userId: p.recipientUserId,
            type: 'transfer.received',
            transferId: p.transferId,
            // The recipient sees what they got, in their own currency.
            payload: p.credit
              ? { amount: p.credit.amount, currency: p.credit.currency }
              : { amount: p.amount, currency: p.currency },
          });
        }
      } else if (env.type === 'TransferFailed') {
        rows.push({
          userId: p.ownerId,
          type: 'transfer.failed',
          transferId: p.transferId,
          payload: { amount: p.amount, currency: p.currency, reason: p.reason },
        });
      }
      return rows.length > 0
        ? { kind: 'feed', rows, live }
        : { kind: 'live', live };
    }
    case 'SplitBillCreated': {
      requireSchemaVersion(env.schemaVersion);
      const p = parseSplitBillCreated(env.payload);
      // Each participant learns what they are asked to pay. The initiator
      // created the bill themselves, so they get no row.
      return {
        kind: 'feed',
        rows: p.shares.map((s) => ({
          userId: s.userId,
          type: 'split.requested' as const,
          billId: p.billId,
          payload: {
            shareId: s.shareId,
            amount: s.amount,
            currency: p.currency,
            total: p.total,
            dueAt: p.dueAt,
            initiatorId: p.initiatorId,
          },
        })),
        live: [],
      };
    }
    case 'SplitSharePaid': {
      requireSchemaVersion(env.schemaVersion);
      const p = parseSplitSharePaid(env.payload);
      return {
        kind: 'feed',
        rows: [
          {
            userId: p.initiatorId,
            type: 'split.paid',
            billId: p.billId,
            payload: {
              shareId: p.shareId,
              participantUserId: p.participantUserId,
              amount: p.amount,
              currency: p.currency,
            },
          },
        ],
        live: [],
      };
    }
    case 'SplitBillSettled': {
      requireSchemaVersion(env.schemaVersion);
      const p = parseSplitBillSettled(env.payload);
      return {
        kind: 'feed',
        rows: [
          {
            userId: p.initiatorId,
            type: 'split.settled',
            billId: p.billId,
            payload: { total: p.total, currency: p.currency },
          },
        ],
        live: [],
      };
    }
    case 'SplitShareOverdue': {
      requireSchemaVersion(env.schemaVersion);
      const p = parseSplitShareOverdue(env.payload);
      const base = {
        shareId: p.shareId,
        amount: p.amount,
        currency: p.currency,
        dueAt: p.dueAt,
        reminderNumber: p.reminderNumber,
      };
      const rows: NewActivityItem[] = [
        {
          // The reminder itself: every time, to the one who owes.
          userId: p.participantUserId,
          type: 'split.overdue',
          billId: p.billId,
          payload: { ...base, role: 'participant' },
        },
      ];
      // The initiator is told once who is late, not on every reminder.
      if (p.reminderNumber === 1) {
        rows.push({
          userId: p.initiatorId,
          type: 'split.overdue',
          billId: p.billId,
          payload: {
            ...base,
            role: 'initiator',
            participantUserId: p.participantUserId,
          },
        });
      }
      return { kind: 'feed', rows, live: [] };
    }
    default:
      return { kind: 'ignored' };
  }
}

function mapLedger(env: EventEnvelope): Mapped {
  if (env.type !== 'BalanceChanged') return { kind: 'ignored' };
  requireSchemaVersion(env.schemaVersion);
  const p = parseBalanceChanged(env.payload);
  return {
    kind: 'live',
    live: [
      {
        userId: p.ownerId,
        message: {
          type: 'balance.changed',
          accountId: p.accountId,
          currency: p.currency,
          postedMinor: p.postedMinor,
          heldMinor: p.heldMinor,
          availableMinor: p.availableMinor,
          streamVersion: p.streamVersion,
        },
      },
    ],
  };
}

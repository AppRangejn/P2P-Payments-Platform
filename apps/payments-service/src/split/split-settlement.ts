import { randomUUID } from 'crypto';
import { Currency } from '../money/currencies';
import { formatMinor } from '../money/money';
import { EVENTS_TOPIC } from '../transfers/transfers.service';
import { billStatus } from './split-domain';

/** Minimal handle on the saga's open transaction (same shape as its writeEvent). */
interface Tx {
  query: (sql: string, params: unknown[]) => Promise<unknown>;
}

/** TypeORM returns `[rows, count]` for UPDATE ... RETURNING, plain rows for SELECT. */
function rowsOf<T>(result: unknown): T[] {
  if (
    Array.isArray(result) &&
    result.length === 2 &&
    Array.isArray(result[0]) &&
    typeof result[1] === 'number'
  ) {
    return result[0] as T[];
  }
  return result as T[];
}

/**
 * Marks a share PAID when its transfer COMPLETED, inside the SAME transaction
 * as the saga's state change (`TransferRepository.apply`): the share is paid
 * if and only if its transfer is completed, with no event bus in between
 * (ADR 0013, invariant: share PAID <=> one COMPLETED transfer).
 *
 * Safe to run twice for one transfer (the `status = 'UNPAID'` guard makes the
 * second run a no-op) and concurrency-safe across shares of one bill: the bill
 * row is locked FIRST, so two shares completing at the same moment cannot both
 * count "n-1 paid" and leave the bill short of SETTLED.
 *
 * Deliberately never throws for business reasons: an exception here would
 * roll back the saga's COMPLETED transition after the money has moved.
 */
export async function settleShare(
  tx: Tx,
  shareId: string,
  headers: Record<string, string>,
): Promise<void> {
  const link = rowsOf<{ bill_id: string }>(
    await tx.query(`SELECT bill_id FROM split_shares WHERE id = $1`, [shareId]),
  )[0];
  if (!link) return;

  const bill = rowsOf<{
    id: string;
    initiator_id: string;
    currency: Currency;
    total_minor: string;
    status: string;
  }>(
    await tx.query(`SELECT * FROM split_bills WHERE id = $1 FOR UPDATE`, [
      link.bill_id,
    ]),
  )[0];
  if (!bill) return;

  const share = rowsOf<{
    id: string;
    participant_user_id: string;
    amount_minor: string;
  }>(
    await tx.query(
      `UPDATE split_shares
          SET status = 'PAID', paid_at = now(), next_reminder_at = NULL
        WHERE id = $1 AND status = 'UNPAID'
        RETURNING id, participant_user_id, amount_minor`,
      [shareId],
    ),
  )[0];
  if (!share) return; // already settled by an earlier run

  const counts = rowsOf<{ paid: number; total: number }>(
    await tx.query(
      `SELECT count(*) FILTER (WHERE status = 'PAID')::int AS paid,
              count(*)::int AS total
         FROM split_shares WHERE bill_id = $1`,
      [bill.id],
    ),
  )[0];
  const next = billStatus(counts.paid, counts.total);
  if (next !== bill.status) {
    await tx.query(
      `UPDATE split_bills SET status = $2, updated_at = now() WHERE id = $1`,
      [bill.id, next],
    );
  }

  await emit(tx, headers, bill.id, 'SplitSharePaid', {
    billId: bill.id,
    shareId: share.id,
    initiatorId: bill.initiator_id,
    participantUserId: share.participant_user_id,
    amount: formatMinor(BigInt(share.amount_minor), bill.currency),
    currency: bill.currency,
  });
  if (next === 'SETTLED') {
    await emit(tx, headers, bill.id, 'SplitBillSettled', {
      billId: bill.id,
      initiatorId: bill.initiator_id,
      total: formatMinor(BigInt(bill.total_minor), bill.currency),
      currency: bill.currency,
    });
  }
}

async function emit(
  tx: Tx,
  headers: Record<string, string>,
  billId: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await tx.query(
    `INSERT INTO outbox
       (event_id, topic, message_key, type, schema_version, payload, headers)
     VALUES ($1, $2, $3, $4, 1, $5::jsonb, $6::jsonb)`,
    [
      randomUUID(),
      EVENTS_TOPIC,
      billId,
      type,
      JSON.stringify(payload),
      JSON.stringify(headers),
    ],
  );
}

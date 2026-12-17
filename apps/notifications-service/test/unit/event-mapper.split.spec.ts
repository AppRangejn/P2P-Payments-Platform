import { EventEnvelope, PermanentError } from '../../src/events/envelope';
import { mapEvent } from '../../src/events/event-mapper';
import { USER_A, USER_B, USER_C } from '../support/tokens';

const TOPIC = 'payments.events.v1';
const roles = { payments: TOPIC, ledger: 'ledger.events.v1' };
const BILL = '99999999-9999-4999-8999-999999999999';
const SHARE = '88888888-8888-4888-8888-888888888888';

const env = (
  type: string,
  payload: Record<string, unknown>,
  schemaVersion = 1,
): EventEnvelope => ({
  eventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  type,
  schemaVersion,
  aggregateId: BILL,
  occurredAt: '2026-12-17T10:00:00.000Z',
  payload,
});
const paid = {
  billId: BILL,
  shareId: SHARE,
  initiatorId: USER_A,
  participantUserId: USER_B,
  amount: '33.34',
  currency: 'USD',
};

describe('mapEvent: Split Bill events', () => {
  it('SplitBillCreated: one "requested" row per participant, none for the initiator', () => {
    const m = mapEvent(
      roles,
      TOPIC,
      env('SplitBillCreated', {
        billId: BILL,
        initiatorId: USER_A,
        currency: 'USD',
        total: '100.00',
        dueAt: '2026-12-20T10:00:00.000Z',
        shares: [
          { shareId: SHARE, userId: USER_B, amount: '50.00' },
          { shareId: BILL, userId: USER_C, amount: '50.00' },
        ],
      }),
    );
    expect(m.kind).toBe('feed');
    if (m.kind !== 'feed') return;
    expect(m.rows.map((r) => [r.userId, r.type, r.billId])).toEqual([
      [USER_B, 'split.requested', BILL],
      [USER_C, 'split.requested', BILL],
    ]);
    expect(m.rows[0].transferId).toBeUndefined();
    expect(m.rows[0].payload).toMatchObject({
      amount: '50.00',
      total: '100.00',
      currency: 'USD',
    });
  });

  it('SplitSharePaid and SplitBillSettled go to the initiator', () => {
    const p = mapEvent(roles, TOPIC, env('SplitSharePaid', paid));
    expect(p).toMatchObject({
      kind: 'feed',
      rows: [{ userId: USER_A, type: 'split.paid', billId: BILL }],
    });
    const s = mapEvent(
      roles,
      TOPIC,
      env('SplitBillSettled', {
        billId: BILL,
        initiatorId: USER_A,
        total: '100.00',
        currency: 'USD',
      }),
    );
    expect(s).toMatchObject({
      kind: 'feed',
      rows: [{ userId: USER_A, type: 'split.settled', billId: BILL }],
    });
  });

  it('SplitShareOverdue: participant every time, initiator only on the first reminder', () => {
    const overdue = (n: number) =>
      mapEvent(
        roles,
        TOPIC,
        env('SplitShareOverdue', {
          ...paid,
          dueAt: '2026-12-17T09:00:00.000Z',
          reminderNumber: n,
        }),
      );
    const first = overdue(1);
    const second = overdue(2);
    if (first.kind !== 'feed' || second.kind !== 'feed') throw new Error();
    expect(first.rows.map((r) => [r.userId, r.payload.role])).toEqual([
      [USER_B, 'participant'],
      [USER_A, 'initiator'],
    ]);
    expect(second.rows.map((r) => r.userId)).toEqual([USER_B]);
  });

  it.each([
    ['unsupported schemaVersion', () => env('SplitSharePaid', paid, 2)],
    ['bad amount', () => env('SplitSharePaid', { ...paid, amount: '1e3' })],
    ['bad id', () => env('SplitSharePaid', { ...paid, billId: 'nope' })],
    [
      'reminderNumber 0',
      () =>
        env('SplitShareOverdue', {
          ...paid,
          dueAt: '2026-12-17T09:00:00.000Z',
          reminderNumber: 0,
        }),
    ],
    [
      'no shares',
      () =>
        env('SplitBillCreated', {
          billId: BILL,
          initiatorId: USER_A,
          currency: 'USD',
          total: '1.00',
          shares: [],
        }),
    ],
  ])('is a permanent error (DLQ) for %s', (_n, make) => {
    expect(() => mapEvent(roles, TOPIC, make())).toThrow(PermanentError);
  });
});

import { PermanentError, EventEnvelope } from '../../src/events/envelope';
import { mapEvent } from '../../src/events/event-mapper';
const PAYMENTS_TOPIC = 'payments.events.v1';
const LEDGER_TOPIC = 'ledger.events.v1';
const roles = { payments: PAYMENTS_TOPIC, ledger: LEDGER_TOPIC };
import { USER_A, USER_B } from '../support/tokens';

const TRANSFER = '99999999-9999-4999-8999-999999999999';
const env = (
  type: string,
  payload: Record<string, unknown>,
  schemaVersion = 1,
): EventEnvelope => ({
  eventId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  type,
  schemaVersion,
  aggregateId: TRANSFER,
  occurredAt: '2026-12-17T10:00:00.000Z',
  payload,
});
const status = (over: Record<string, unknown> = {}) => ({
  transferId: TRANSFER,
  ownerId: USER_A,
  recipientUserId: USER_B,
  state: 'COMPLETED',
  amount: '10.00',
  currency: 'USD',
  credit: { amount: '9.20', currency: 'EUR' },
  terminal: true,
  ...over,
});

describe('mapEvent', () => {
  it('TransferCreated: one feed row for the owner and a live status', () => {
    const m = mapEvent(
      roles,
      PAYMENTS_TOPIC,
      env('TransferCreated', {
        transferId: TRANSFER,
        ownerId: USER_A,
        fromWalletId: USER_B,
        amount: '10.00',
        currency: 'USD',
        toCurrency: 'EUR',
      }),
    );
    expect(m).toMatchObject({
      kind: 'feed',
      rows: [
        { userId: USER_A, type: 'transfer.created', transferId: TRANSFER },
      ],
      live: [
        {
          userId: USER_A,
          message: { type: 'transfer.status', state: 'CREATED' },
        },
      ],
    });
  });

  it('TransferCompleted: owner gets completed, recipient gets received in THEIR currency', () => {
    const m = mapEvent(
      roles,
      PAYMENTS_TOPIC,
      env('TransferCompleted', status()),
    );
    if (m.kind !== 'feed') throw new Error('expected feed');
    expect(m.rows).toEqual([
      expect.objectContaining({ userId: USER_A, type: 'transfer.completed' }),
      {
        userId: USER_B,
        type: 'transfer.received',
        transferId: TRANSFER,
        payload: { amount: '9.20', currency: 'EUR' },
      },
    ]);
    // Only the sender follows the saga live; the recipient has no status stream.
    expect(m.live.map((l) => l.userId)).toEqual([USER_A]);
  });

  it('TransferCompleted to oneself or without a recipient adds no received row', () => {
    for (const over of [
      { recipientUserId: USER_A },
      { recipientUserId: null },
    ]) {
      const m = mapEvent(
        roles,
        PAYMENTS_TOPIC,
        env('TransferCompleted', status(over)),
      );
      if (m.kind !== 'feed') throw new Error('expected feed');
      expect(m.rows.map((r) => r.type)).toEqual(['transfer.completed']);
    }
  });

  it('TransferFailed: owner row carries the machine reason, not an upstream body', () => {
    const m = mapEvent(
      roles,
      PAYMENTS_TOPIC,
      env(
        'TransferFailed',
        status({ state: 'FAILED', credit: null, reason: 'insufficient_funds' }),
      ),
    );
    if (m.kind !== 'feed') throw new Error('expected feed');
    expect(m.rows).toEqual([
      {
        userId: USER_A,
        type: 'transfer.failed',
        transferId: TRANSFER,
        payload: {
          amount: '10.00',
          currency: 'USD',
          reason: 'insufficient_funds',
        },
      },
    ]);
  });

  it('TransferStatusChanged is live-only (nothing stored)', () => {
    const m = mapEvent(
      roles,
      PAYMENTS_TOPIC,
      env(
        'TransferStatusChanged',
        status({ state: 'HELD', credit: null, terminal: false }),
      ),
    );
    expect(m).toMatchObject({
      kind: 'live',
      live: [{ userId: USER_A, message: { state: 'HELD' } }],
    });
  });

  it('BalanceChanged goes only to the account owner, live-only', () => {
    const m = mapEvent(
      roles,
      LEDGER_TOPIC,
      env('BalanceChanged', {
        accountId: USER_B,
        ownerId: USER_A,
        currency: 'USD',
        postedMinor: '1000',
        heldMinor: '100',
        availableMinor: '900',
        streamVersion: 7,
        causes: [],
      }),
    );
    expect(m).toEqual({
      kind: 'live',
      live: [
        {
          userId: USER_A,
          message: {
            type: 'balance.changed',
            accountId: USER_B,
            currency: 'USD',
            postedMinor: '1000',
            heldMinor: '100',
            availableMinor: '900',
            streamVersion: 7,
          },
        },
      ],
    });
  });

  it('ignores unknown types and known types on the wrong topic (forward compatible)', () => {
    expect(mapEvent(roles, PAYMENTS_TOPIC, env('SplitCreated', {}))).toEqual({
      kind: 'ignored',
    });
    expect(mapEvent(roles, LEDGER_TOPIC, env('TransferCreated', {}))).toEqual({
      kind: 'ignored',
    });
    expect(mapEvent(roles, 'other.topic', env('TransferCreated', {}))).toEqual({
      kind: 'ignored',
    });
  });

  it.each([
    [
      'unsupported schemaVersion',
      env('TransferCompleted', status(), 2),
      'unsupported_schema_version',
    ],
    [
      'a bad amount',
      env('TransferCompleted', status({ amount: '1e3' })),
      'invalid_payload',
    ],
    [
      'a bad currency',
      env('TransferCompleted', status({ currency: 'usd' })),
      'invalid_payload',
    ],
    [
      'an unknown state',
      env('TransferStatusChanged', status({ state: 'WAT' })),
      'invalid_payload',
    ],
    [
      'a missing owner',
      env('TransferFailed', status({ ownerId: undefined })),
      'invalid_payload',
    ],
    [
      'a non-UUID recipient',
      env('TransferCompleted', status({ recipientUserId: 'bob' })),
      'invalid_payload',
    ],
    [
      'a hostile reason',
      env('TransferFailed', status({ reason: '<script>' })),
      'invalid_payload',
    ],
  ])('rejects %s permanently (DLQ), not retried', (_n, event, reason) => {
    expect.assertions(2);
    try {
      mapEvent(roles, PAYMENTS_TOPIC, event);
    } catch (e) {
      expect(e).toBeInstanceOf(PermanentError);
      expect((e as PermanentError).reason).toBe(reason);
    }
  });

  it('rejects a negative or fractional balance (minor units are non-negative integers)', () => {
    for (const postedMinor of ['-1', '1.5', '']) {
      expect(() =>
        mapEvent(
          roles,
          LEDGER_TOPIC,
          env('BalanceChanged', {
            accountId: USER_B,
            ownerId: USER_A,
            currency: 'USD',
            postedMinor,
            heldMinor: '0',
            availableMinor: '0',
            streamVersion: 1,
          }),
        ),
      ).toThrow(PermanentError);
    }
  });
});

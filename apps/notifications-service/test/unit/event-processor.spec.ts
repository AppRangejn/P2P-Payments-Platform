import { ConfigService } from '@nestjs/config';
import {
  EventProcessor,
  isDataRejection,
  metricType,
} from '../../src/consumer/event-processor';
import { PermanentError } from '../../src/events/envelope';

const TOPIC = 'payments.events.v1';

function envelope(occurredAt: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      eventId: '11111111-1111-4111-8111-111111111111',
      type: 'TransferCreated',
      schemaVersion: 1,
      aggregateId: '22222222-2222-4222-8222-222222222222',
      occurredAt,
      payload: {},
    }),
  );
}

describe('metricType', () => {
  // Review finding: Split events were all labelled "other".
  it.each([
    'TransferCreated',
    'BalanceChanged',
    'SplitBillCreated',
    'SplitSharePaid',
    'SplitBillSettled',
    'SplitShareOverdue',
  ])('%s keeps its own metric label', (type) => {
    expect(metricType(type)).toBe(type);
  });
  it('an unknown type is one bounded label, not a new series', () => {
    expect(metricType('SomethingNew')).toBe('other');
  });
});

describe('isDataRejection', () => {
  it.each([['22008'], ['22003'], ['23514'], ['23502'], ['23503']])(
    '%s is permanent',
    (code) => {
      expect(isDataRejection({ driverError: { code } })).toBe(true);
    },
  );
  it.each([['40001'], ['57P01'], ['08006'], ['23505']])(
    '%s is transient',
    (code) => {
      expect(isDataRejection({ driverError: { code } })).toBe(false);
    },
  );
  it('a generic error is transient', () => {
    expect(isDataRejection(new Error('boom'))).toBe(false);
  });
});

describe('EventProcessor error classification', () => {
  const config = new ConfigService({});
  const U = '33333333-3333-4333-8333-333333333333';
  const T = '22222222-2222-4222-8222-222222222222';
  const valid = Buffer.from(
    JSON.stringify({
      eventId: '11111111-1111-4111-8111-111111111111',
      type: 'TransferCreated',
      schemaVersion: 1,
      aggregateId: T,
      occurredAt: '2026-01-01T00:00:00.000Z',
      payload: {
        transferId: T,
        ownerId: U,
        fromWalletId: U,
        amount: '10.00',
        currency: 'USD',
        toCurrency: 'EUR',
      },
    }),
  );

  it('an absurd occurredAt is rejected before touching the database', async () => {
    const applyEvent = jest.fn();
    const p = new EventProcessor({ applyEvent } as never, config);
    await expect(
      p.process(TOPIC, envelope('-271821-04-20T00:00:00.000Z')),
    ).rejects.toMatchObject({ reason: 'invalid_envelope' });
    expect(applyEvent).not.toHaveBeenCalled();
  });

  it('a database data exception becomes a PermanentError', async () => {
    const applyEvent = jest
      .fn()
      .mockRejectedValue({ driverError: { code: '22003' } });
    const p = new EventProcessor({ applyEvent } as never, config);
    const err = await p.process(TOPIC, valid).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentError);
    expect(err.reason).toBe('db_rejected');
    expect(applyEvent).toHaveBeenCalledTimes(1);
  });

  it('a transient database error is rethrown unchanged', async () => {
    const boom = { driverError: { code: '40001' } };
    const applyEvent = jest.fn().mockRejectedValue(boom);
    const p = new EventProcessor({ applyEvent } as never, config);
    await expect(p.process(TOPIC, valid)).rejects.toBe(boom);
  });
});

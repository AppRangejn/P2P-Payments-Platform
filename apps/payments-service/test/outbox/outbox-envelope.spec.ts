import {
  nextDelayMs,
  OutboxRow,
  toEnvelope,
  toOutboundMessage,
} from '../../src/outbox/outbox-envelope';

const row: OutboxRow = {
  id: '42',
  eventId: '0b6a3d1e-6c1f-4f0e-9d44-2f5a1c9a7e10',
  topic: 'payments.events.v1',
  messageKey: 'acc-1',
  type: 'TransferCompleted',
  schemaVersion: 1,
  payload: { transferId: 'acc-1', postedMinor: '12345678901234567890' },
  headers: { traceparent: '00-abc-def-01' },
  createdAt: new Date('2026-12-16T10:00:00.000Z'),
};

describe('outbox envelope', () => {
  it('maps a row to the ADR 0001 envelope', () => {
    expect(toEnvelope(row)).toEqual({
      eventId: row.eventId,
      type: 'TransferCompleted',
      schemaVersion: 1,
      aggregateId: 'acc-1',
      occurredAt: '2026-12-16T10:00:00.000Z',
      payload: row.payload,
    });
  });

  it('keeps big minor-unit amounts as strings on the wire', () => {
    const { value } = toOutboundMessage(row);
    expect(JSON.parse(value).payload.postedMinor).toBe('12345678901234567890');
  });

  it('keys by the aggregate id and copies stored headers', () => {
    const msg = toOutboundMessage(row);
    expect(msg.topic).toBe('payments.events.v1');
    expect(msg.key).toBe('acc-1');
    expect(msg.headers).toEqual({
      traceparent: '00-abc-def-01',
      'event-id': row.eventId,
      'event-type': 'TransferCompleted',
      'schema-version': '1',
    });
  });

  it('does not let stored headers override routing metadata', () => {
    const msg = toOutboundMessage({
      ...row,
      headers: { 'event-id': 'forged', 'schema-version': '99' },
    });
    expect(msg.headers['event-id']).toBe(row.eventId);
    expect(msg.headers['schema-version']).toBe('1');
  });

  it('drops non-string stored headers instead of stringifying them', () => {
    const msg = toOutboundMessage({
      ...row,
      headers: { traceparent: 'ok', n: 5, o: { a: 1 } },
    });
    expect(msg.headers.traceparent).toBe('ok');
    expect(msg.headers).not.toHaveProperty('n');
    expect(msg.headers).not.toHaveProperty('o');
  });
});

describe('nextDelayMs', () => {
  const noJitter = () => 0;
  it('polls at the interval while healthy', () => {
    expect(nextDelayMs(1000, 0, noJitter)).toBe(1000);
  });
  it('backs off exponentially after failures and caps', () => {
    expect(nextDelayMs(1000, 1, noJitter)).toBe(2000);
    expect(nextDelayMs(1000, 3, noJitter)).toBe(8000);
    expect(nextDelayMs(1000, 50, noJitter)).toBe(30_000);
  });
  it('adds at most 20% jitter', () => {
    expect(nextDelayMs(1000, 1, () => 1)).toBe(2400);
  });
});

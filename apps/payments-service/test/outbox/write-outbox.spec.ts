import { EVENTS_TOPIC, writeOutbox } from '../../src/outbox/write-outbox';

describe('writeOutbox', () => {
  it('writes one parameterised outbox row with the shared topic and schema version', async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const tx = {
      query: (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return Promise.resolve([]);
      },
    };
    await writeOutbox(tx, {
      type: 'SplitBillCreated',
      key: 'bill-1',
      payload: { billId: 'bill-1' },
      headers: { 'correlation-id': 'c-1' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/INSERT INTO outbox/);
    const [eventId, topic, key, type, payload, headers] = calls[0].params;
    expect(eventId).toMatch(/^[0-9a-f-]{36}$/);
    expect(topic).toBe(EVENTS_TOPIC);
    expect(topic).toBe('payments.events.v1');
    expect(key).toBe('bill-1');
    expect(type).toBe('SplitBillCreated');
    expect(JSON.parse(payload as string)).toEqual({ billId: 'bill-1' });
    expect(JSON.parse(headers as string)).toEqual({ 'correlation-id': 'c-1' });
  });

  it('defaults to empty headers and gives every row a fresh event id', async () => {
    const ids: unknown[] = [];
    const headers: unknown[] = [];
    const tx = {
      query: (_sql: string, params: unknown[]) => {
        ids.push(params[0]);
        headers.push(params[5]);
        return Promise.resolve([]);
      },
    };
    await writeOutbox(tx, { type: 'A', key: 'k', payload: {} });
    await writeOutbox(tx, { type: 'A', key: 'k', payload: {} });
    expect(ids[0]).not.toBe(ids[1]);
    expect(headers).toEqual(['{}', '{}']);
  });
});

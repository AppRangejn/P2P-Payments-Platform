import { PermanentError, parseEnvelope } from '../../src/events/envelope';

const valid = {
  eventId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
  type: 'TransferCreated',
  schemaVersion: 1,
  aggregateId: 'agg-1',
  occurredAt: '2026-12-17T10:00:00.000Z',
  payload: { a: 1 },
};
const reasonOf = (raw: Buffer | string | null): string | undefined => {
  try {
    parseEnvelope(raw);
  } catch (e) {
    return e instanceof PermanentError ? e.reason : 'not-permanent';
  }
  return undefined;
};

describe('parseEnvelope', () => {
  it('accepts a valid envelope, normalising id case and timestamp', () => {
    const env = parseEnvelope(Buffer.from(JSON.stringify(valid)));
    expect(env.eventId).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(env.occurredAt).toBe('2026-12-17T10:00:00.000Z');
  });

  it.each([
    ['null value (tombstone)', null, 'empty'],
    ['invalid JSON', '{nope', 'invalid_json'],
    ['a JSON array', '[1]', 'invalid_envelope'],
    [
      'oversized message',
      JSON.stringify({ ...valid, payload: { x: 'a'.repeat(70000) } }),
      'too_large',
    ],
    [
      'a non-UUID event id',
      JSON.stringify({ ...valid, eventId: '1' }),
      'invalid_envelope',
    ],
    [
      'a type with odd characters',
      JSON.stringify({ ...valid, type: 'a b;--' }),
      'invalid_envelope',
    ],
    [
      'schemaVersion 0',
      JSON.stringify({ ...valid, schemaVersion: 0 }),
      'invalid_envelope',
    ],
    [
      'a string schemaVersion',
      JSON.stringify({ ...valid, schemaVersion: '1' }),
      'invalid_envelope',
    ],
    [
      'a bad timestamp',
      JSON.stringify({ ...valid, occurredAt: 'yesterday' }),
      'invalid_envelope',
    ],
    [
      'a missing payload',
      JSON.stringify({ ...valid, payload: undefined }),
      'invalid_envelope',
    ],
    [
      'an array payload',
      JSON.stringify({ ...valid, payload: [] }),
      'invalid_envelope',
    ],
  ])('rejects %s as a permanent error', (_n, raw, reason) => {
    expect(reasonOf(typeof raw === 'string' ? raw : raw)).toBe(reason);
  });
});

import { BadRequestException } from '@nestjs/common';
import { idempotencyKeyOf } from '../../src/common/headers';

describe('idempotencyKeyOf', () => {
  it('required: missing is 400', () => {
    expect(() => idempotencyKeyOf(undefined, true)).toThrow(
      BadRequestException,
    );
  });
  it('optional: missing is undefined', () => {
    expect(idempotencyKeyOf(undefined, false)).toBeUndefined();
  });
  it.each(['', 'a b', 'x'.repeat(129), 'k\r\nInjected: 1', 'ключ'])(
    'rejects %j',
    (k) => {
      expect(() => idempotencyKeyOf(k, false)).toThrow(BadRequestException);
    },
  );
  it('passes a valid key through unchanged', () => {
    expect(idempotencyKeyOf('transfer:2026-01.abc_1', true)).toBe(
      'transfer:2026-01.abc_1',
    );
  });
  it('rejects a repeated header (array)', () => {
    expect(() => idempotencyKeyOf(['a', 'b'], true)).toThrow(
      BadRequestException,
    );
  });
});

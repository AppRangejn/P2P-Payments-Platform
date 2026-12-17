import { describe, expect, it } from 'vitest';
import { backoffDelay } from '@/lib/backoff';
import { IdempotentAttempt, isUnknownOutcome } from '@/lib/idempotency';
import { minorToMajor, validateAmount } from '@/lib/money';
import { safeNext } from '@/lib/safe-redirect';

describe('minorToMajor', () => {
  it.each([
    ['12345', 'USD', '123.45'],
    ['5', 'EUR', '0.05'],
    ['0', 'UAH', '0.00'],
    ['100', 'USD', '1.00'],
    ['-5', 'USD', '-0.05'],
    ['-12345', 'USD', '-123.45'],
    ['900719925474099312345', 'USD', '9007199254740993123.45'], // beyond Number.MAX_SAFE_INTEGER
  ])('%s %s -> %s', (minor, cur, out) => {
    expect(minorToMajor(minor, cur)).toBe(out);
  });
  it('rejects non-integers and unknown currencies', () => {
    expect(() => minorToMajor('1.5', 'USD')).toThrow();
    expect(() => minorToMajor('1', 'JPY')).toThrow();
  });
});

describe('validateAmount', () => {
  it('accepts valid amounts and rejects bad ones', () => {
    expect(validateAmount('20.00', 'USD')).toBeNull();
    expect(validateAmount('0.01', 'USD')).toBeNull();
    expect(validateAmount('20.001', 'USD')).not.toBeNull(); // too many decimals
    expect(validateAmount('0', 'USD')).not.toBeNull();
    expect(validateAmount('0.00', 'USD')).not.toBeNull();
    expect(validateAmount('-1', 'USD')).not.toBeNull();
    expect(validateAmount('1e3', 'USD')).not.toBeNull();
    expect(validateAmount('1,5', 'USD')).not.toBeNull();
    expect(validateAmount('', 'USD')).not.toBeNull();
  });
});

describe('backoffDelay', () => {
  it('grows exponentially, is capped, and uses full jitter', () => {
    expect(backoffDelay(1, undefined, () => 0.999)).toBeLessThan(1000);
    expect(backoffDelay(3, undefined, () => 0.999)).toBeLessThan(4000);
    expect(backoffDelay(3, undefined, () => 0.999)).toBeGreaterThanOrEqual(3000);
    expect(backoffDelay(50, undefined, () => 0.999)).toBeLessThan(30_000);
    expect(backoffDelay(50, undefined, () => 0.999)).toBeGreaterThanOrEqual(29_000);
    expect(backoffDelay(5, undefined, () => 0)).toBe(0);
  });
});

describe('safeNext', () => {
  it('allows same-origin paths only', () => {
    expect(safeNext('/transfer?x=1')).toBe('/transfer?x=1');
    for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', 'javascript:alert(1)', '/login', '/session/refresh?next=/', '', null, undefined, '/a\nb']) {
      expect(safeNext(bad as string | null)).toBe('/wallets');
    }
  });
});

describe('IdempotentAttempt', () => {
  const make = () => {
    let n = 0;
    return new IdempotentAttempt(() => `key-${++n}`);
  };
  it('reuses the key for the same body until a definite outcome', () => {
    const a = make();
    expect(a.begin('body-1')).toBe('key-1');
    expect(a.begin('body-1')).toBe('key-1'); // retry after unknown outcome
    a.settle();
    expect(a.begin('body-1')).toBe('key-2'); // new action after success
  });
  it('issues a new key when the request body changed', () => {
    const a = make();
    expect(a.begin('body-1')).toBe('key-1');
    expect(a.begin('body-2')).toBe('key-2'); // same key + other body would be a server conflict
  });
  it('classifies unknown outcomes', () => {
    expect([null, 502, 503, 504].every(isUnknownOutcome)).toBe(true);
    expect([200, 202, 400, 409, 422, 429].some(isUnknownOutcome)).toBe(false);
  });
});

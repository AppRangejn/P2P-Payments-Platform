import { HttpException } from '@nestjs/common';
import { publicErrorBody, relay } from '../../src/upstream/proxy';

function fakeRes() {
  const headers: Record<string, string> = {};
  return {
    headers,
    statusCode: 200,
    setHeader(n: string, v: string) {
      headers[n] = v;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
  };
}
const up = (status: number, body: unknown, h: Record<string, string> = {}) => ({
  status,
  body,
  headers: new Headers(h),
});

describe('publicErrorBody', () => {
  it('keeps only the standard shape and drops internals', () => {
    const out = publicErrorBody(409, {
      statusCode: 409,
      error: 'Conflict',
      message: 'Insufficient funds',
      code: 'INSUFFICIENT_FUNDS',
      stack: 'at Foo (/app/src/x.ts:1)',
      query: 'SELECT * FROM wallets',
      userId: 'secret',
    });
    expect(out).toEqual({
      statusCode: 409,
      error: 'Conflict',
      message: 'Insufficient funds',
      code: 'INSUFFICIENT_FUNDS',
    });
  });

  it('caps long text and message arrays, ignores non-strings', () => {
    const out = publicErrorBody(400, {
      message: Array.from({ length: 50 }, () => 'x'.repeat(1000)),
      error: { nested: true },
    }) as { message: string[]; error?: string };
    expect(out.message).toHaveLength(20);
    expect(out.message[0]).toHaveLength(300);
    expect(out.error).toBeUndefined();
  });

  it('copes with a missing or non-object body', () => {
    expect(publicErrorBody(404, undefined)).toEqual({ statusCode: 404 });
    expect(publicErrorBody(404, 'html')).toEqual({ statusCode: 404 });
  });
});

describe('relay', () => {
  it('forwards status, body and only allow-listed headers on success', () => {
    const res = fakeRes();
    const body = relay(
      up(
        202,
        { id: 't1' },
        {
          'idempotent-replayed': 'true',
          location: '/transfers/t1',
          'set-cookie': 'evil=1',
          'x-powered-by': 'express',
        },
      ),
      res as never,
    );
    expect(body).toEqual({ id: 't1' });
    expect(res.statusCode).toBe(202);
    expect(res.headers).toEqual({
      'idempotent-replayed': 'true',
      location: '/transfers/t1',
    });
  });

  it('turns a 4xx into an HttpException with a sanitized body and keeps Retry-After', () => {
    const res = fakeRes();
    let caught: HttpException | undefined;
    try {
      relay(
        up(429, { message: 'slow down', stack: 'x' }, { 'retry-after': '7' }),
        res as never,
      );
    } catch (e) {
      caught = e as HttpException;
    }
    expect(caught?.getStatus()).toBe(429);
    expect(caught?.getResponse()).toEqual({
      statusCode: 429,
      message: 'slow down',
    });
    expect(res.headers['retry-after']).toBe('7');
  });

  it('returns null for an empty success body', () => {
    expect(relay(up(200, undefined), fakeRes() as never)).toBeNull();
  });
});

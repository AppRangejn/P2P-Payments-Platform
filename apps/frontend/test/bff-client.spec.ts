import { describe, expect, it, vi } from 'vitest';
import { BffClient, BffError } from '@/lib/bff-client';

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('BffClient', () => {
  it('sends credentials and the CSRF header on non-GET only', async () => {
    const f = vi.fn(async () => json(200, { ok: 1 }));
    const c = new BffClient('http://bff', f as never);
    await c.request('/x');
    await c.request('/y', { method: 'POST', body: { a: 1 } });
    const calls = f.mock.calls as unknown as [string, RequestInit][];
    const get = calls[0][1];
    const post = calls[1][1];
    expect(get.credentials).toBe('include');
    expect(get.headers).not.toHaveProperty('X-Requested-With');
    expect(post.credentials).toBe('include');
    expect(post.headers).toMatchObject({ 'X-Requested-With': 'bff', 'Content-Type': 'application/json' });
  });

  it('runs ONE refresh for parallel 401s, then retries each request once', async () => {
    let refreshes = 0;
    let fresh = false;
    const f = vi.fn(async (url: string) => {
      if (url.endsWith('/auth/refresh')) {
        refreshes++;
        await new Promise((r) => setTimeout(r, 10));
        fresh = true;
        return json(200);
      }
      return fresh ? json(200, { v: 1 }) : json(401, { message: 'no' });
    });
    const c = new BffClient('http://bff', f as never);
    const out = await Promise.all([c.request('/a'), c.request('/b'), c.request('/c')]);
    expect(out).toEqual([{ v: 1 }, { v: 1 }, { v: 1 }]);
    expect(refreshes).toBe(1);
  });

  it('calls onSessionLost and throws when the refresh fails', async () => {
    const lost = vi.fn();
    const f = vi.fn(async (url: string) => (url.endsWith('/auth/refresh') ? json(401) : json(401)));
    const c = new BffClient('http://bff', f as never, lost);
    await expect(c.request('/a')).rejects.toMatchObject({ status: 401 });
    expect(lost).toHaveBeenCalledOnce();
  });

  it('does not loop: a 401 after a successful refresh is final', async () => {
    const f = vi.fn(async (url: string) => (url.endsWith('/auth/refresh') ? json(200) : json(401)));
    const c = new BffClient('http://bff', f as never, vi.fn());
    await expect(c.request('/a')).rejects.toBeInstanceOf(BffError);
    expect(f.mock.calls.filter(([u]) => String(u).endsWith('/a'))).toHaveLength(2);
  });

  it('maps network failure to status null and shows only the BFF message otherwise', async () => {
    const c1 = new BffClient('http://bff', (async () => { throw new TypeError('fetch failed'); }) as never);
    await expect(c1.request('/a')).rejects.toMatchObject({ status: null });
    const c2 = new BffClient('http://bff', (async () => json(422, { message: 'Недостатньо коштів', stack: 'secret' })) as never);
    await expect(c2.request('/a')).rejects.toMatchObject({ status: 422, message: 'Недостатньо коштів' });
  });
});

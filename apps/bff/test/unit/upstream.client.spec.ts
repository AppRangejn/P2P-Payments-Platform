import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
} from '@nestjs/common';
import { CircuitBreaker } from '../../src/upstream/circuit-breaker';
import { UpstreamClient } from '../../src/upstream/upstream.client';

function res(
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers,
  });
}

function make(
  fetchImpl: jest.Mock,
  opts: { retries?: number; failureThreshold?: number } = {},
) {
  let now = 0;
  const breaker = new CircuitBreaker({
    failureThreshold: opts.failureThreshold ?? 5,
    openMs: 1000,
    now: () => now,
  });
  const sleep = jest.fn().mockResolvedValue(undefined);
  const client = new UpstreamClient({
    name: 'payments',
    baseUrl: 'http://up',
    timeoutMs: 200,
    retries: opts.retries ?? 2,
    breaker,
    sleep,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { client, sleep, advance: (ms: number) => (now += ms) };
}

describe('UpstreamClient: empty 2xx answers', () => {
  // Review finding: ledger's logout answers 204 without a body,
  // which was reported as "applied but unusable" (502 + bad_body metric).
  const post = { method: 'POST', path: '/auth/logout', body: {} } as const;

  it('a 204 without a body is a success when the caller expects no body', async () => {
    const f = jest.fn().mockResolvedValue(res(204));
    const { client } = make(f);
    const out = await client.request({ ...post, emptyBodyOk: true });
    expect(out.status).toBe(204);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('without that flag an empty 2xx POST answer stays "outcome unknown" (502)', async () => {
    const { client } = make(jest.fn().mockResolvedValue(res(204)));
    await expect(client.request(post)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });
});

describe('UpstreamClient', () => {
  it('forwards the token, key and correlation id; returns status, headers, body', async () => {
    const f = jest
      .fn()
      .mockResolvedValue(
        res(202, { id: 't' }, { 'idempotent-replayed': 'true' }),
      );
    const { client } = make(f);
    const out = await client.request({
      method: 'POST',
      path: '/transfers',
      token: 'tok',
      body: { a: 1 },
      idempotencyKey: 'k1',
      correlationId: 'c1',
    });
    expect(out.status).toBe(202);
    expect(out.body).toEqual({ id: 't' });
    expect(out.headers.get('idempotent-replayed')).toBe('true');
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('http://up/transfers');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer tok',
      'Idempotency-Key': 'k1',
      'X-Correlation-Id': 'c1',
      'Content-Type': 'application/json',
    });
    expect(init.body).toBe('{"a":1}');
    expect(init.redirect).toBe('error');
  });

  it('a 4xx is an answer: returned as is, not retried, breaker stays closed', async () => {
    const f = jest.fn().mockResolvedValue(res(409, { message: 'no funds' }));
    const { client } = make(f);
    const out = await client.request({ method: 'GET', path: '/x' });
    expect(out.status).toBe(409);
    expect(f).toHaveBeenCalledTimes(1);
    expect(client.breakerState).toBe('closed');
  });

  it('GET is retried on a network error and then succeeds', async () => {
    const f = jest
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(res(200, { ok: 1 }));
    const { client, sleep } = make(f);
    const out = await client.request({ method: 'GET', path: '/x' });
    expect(out.body).toEqual({ ok: 1 });
    expect(f).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('a POST WITHOUT an idempotency key is sent exactly once (outcome unknown)', async () => {
    const f = jest.fn().mockRejectedValue(new TypeError('fetch failed'));
    const { client } = make(f);
    await expect(
      client.request({ method: 'POST', path: '/wallets/1/deposit', body: {} }),
    ).rejects.toBeInstanceOf(BadGatewayException);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('a POST WITH a key is retried (safe to repeat) up to retries+1 attempts', async () => {
    const f = jest.fn().mockRejectedValue(new TypeError('fetch failed'));
    const { client } = make(f, { retries: 2 });
    await expect(
      client.request({
        method: 'POST',
        path: '/transfers',
        body: {},
        idempotencyKey: 'k',
      }),
    ).rejects.toBeInstanceOf(BadGatewayException);
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('a 5xx never reaches the caller: 502, upstream body not exposed', async () => {
    const f = jest.fn().mockResolvedValue(res(500, { stack: 'secret trace' }));
    const { client } = make(f, { retries: 0 });
    const err = await client
      .request({ method: 'GET', path: '/x' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadGatewayException);
    expect(JSON.stringify(err.getResponse())).not.toContain('secret');
  });

  it('a timeout is 504', async () => {
    const timeout = Object.assign(new Error('timed out'), {
      name: 'TimeoutError',
    });
    const f = jest.fn().mockRejectedValue(timeout);
    const { client } = make(f, { retries: 0 });
    await expect(
      client.request({ method: 'GET', path: '/x' }),
    ).rejects.toBeInstanceOf(GatewayTimeoutException);
  });

  it('opens the breaker after N failures: next call is a fast 503 without a request', async () => {
    const f = jest.fn().mockRejectedValue(new TypeError('down'));
    const { client, advance } = make(f, { retries: 0, failureThreshold: 2 });
    for (let i = 0; i < 2; i++)
      await client.request({ method: 'GET', path: '/x' }).catch(() => 0);
    expect(client.breakerState).toBe('open');
    f.mockClear();
    const err = await client
      .request({ method: 'GET', path: '/x' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(503);
    expect(f).not.toHaveBeenCalled();

    // after the open period one probe goes through and a success closes it
    advance(1500);
    f.mockResolvedValue(res(200, {}));
    await client.request({ method: 'GET', path: '/x' });
    expect(client.breakerState).toBe('closed');
  });

  it('a failed POST says the outcome is unknown; a failed GET does not', async () => {
    const f = jest.fn().mockRejectedValue(new TypeError('down'));
    const { client } = make(f, { retries: 0 });
    const post = await client
      .request({ method: 'POST', path: '/x', body: {}, idempotencyKey: 'k' })
      .catch((e) => e);
    expect(post.getResponse().message).toMatch(/outcome is unknown/);
    const get = await client
      .request({ method: 'GET', path: '/x' })
      .catch((e) => e);
    expect(get.getResponse().message).not.toMatch(/outcome is unknown/);
  });

  it('a 2xx POST with an unusable body is a 502 "outcome unknown", not retried, breaker stays closed', async () => {
    const f = jest
      .fn()
      .mockResolvedValue(new Response('<html>', { status: 201 }));
    const { client } = make(f);
    const err = await client
      .request({ method: 'POST', path: '/x', body: {}, idempotencyKey: 'k' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(BadGatewayException);
    expect(err.getResponse().message).toMatch(/outcome is unknown/);
    expect(f).toHaveBeenCalledTimes(1);
    expect(client.breakerState).toBe('closed');
  });

  it('non-JSON and empty bodies become undefined instead of throwing', async () => {
    const f = jest
      .fn()
      .mockResolvedValue(new Response('<html>', { status: 200 }));
    const { client } = make(f);
    expect(
      (await client.request({ method: 'GET', path: '/x' })).body,
    ).toBeUndefined();
  });
});

describe('UpstreamClient: body size cap', () => {
  it('stops reading a chunked answer without content-length once it is over 1 MiB', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(256 * 1024).fill(97); // "a"
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 40) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const f = jest
      .fn()
      .mockResolvedValue(new Response(stream, { status: 200 }));
    const { client } = make(f);
    const out = await client.request({ method: 'GET', path: '/big' });
    expect(out.body).toBeUndefined();
    // 1 MiB = 4 chunks; a few more may already be queued, but never all 40.
    expect(pulled).toBeLessThan(10);
  });
});

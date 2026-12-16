import { ConfigService } from '@nestjs/config';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { LedgerClient } from '../../src/ledger-client/ledger-client';

/**
 * The real client against a real local HTTP server: what matters here is
 * what goes on the wire (identity, idempotency key) and how every kind of
 * answer is classified, so mocks of `fetch` would prove little.
 */
interface Seen {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: unknown;
}

let server: Server;
let baseUrl: string;
let seen: Seen[];
let handler: (req: IncomingMessage, res: ServerResponse) => void;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw ? JSON.parse(raw) : undefined,
      });
      handler(req, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  seen = [];
});

const reply =
  (status: number, body?: unknown) =>
  (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };

function client(overrides: Record<string, unknown> = {}, url = baseUrl) {
  const values: Record<string, unknown> = {
    LEDGER_SERVICE_URL: url,
    LEDGER_TIMEOUT_MS: 300,
    LEDGER_BREAKER_THRESHOLD: 3,
    LEDGER_BREAKER_OPEN_MS: 200,
    ...overrides,
  };
  const config = { getOrThrow: (k: string) => values[k] } as ConfigService;
  const signer = { sign: (id: string) => `token-for-${id}` };
  return new LedgerClient(config, signer as never);
}

const ctx = { ownerId: 'owner-1', correlationId: 'corr-1' };
const hold = {
  holdId: '11111111-1111-4111-8111-111111111111',
  accountId: '22222222-2222-4222-8222-222222222222',
  amount: '10.00',
  currency: 'USD' as const,
  expiresInSeconds: 900,
  reference: 'transfer:x',
};

describe('LedgerClient: what is sent', () => {
  it('sends a per-call service token for the owner, the key and correlation id', async () => {
    handler = reply(201, { holdId: hold.holdId });
    const out = await client().placeHold(hold, 'transfer:t1:hold', ctx);
    expect(out).toMatchObject({ kind: 'ok', status: 201 });
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe('/internal/v1/holds');
    expect(seen[0].headers.authorization).toBe('Bearer token-for-owner-1');
    expect(seen[0].headers['idempotency-key']).toBe('transfer:t1:hold');
    expect(seen[0].headers['x-correlation-id']).toBe('corr-1');
    expect(seen[0].body).toEqual(hold);
  });

  it('release and capture target the hold id path with their own keys', async () => {
    handler = reply(200, {});
    const c = client();
    await c.releaseHold(hold.holdId, 'saga_compensation', 'k:release', ctx);
    await c.captureHold(hold.holdId, { toAccountId: 'acc' }, 'k:capture', ctx);
    expect(seen.map((s) => s.url)).toEqual([
      `/internal/v1/holds/${hold.holdId}/release`,
      `/internal/v1/holds/${hold.holdId}/capture`,
    ]);
    expect(seen[0].body).toEqual({ reason: 'saga_compensation' });
    expect(seen.map((s) => s.headers['idempotency-key'])).toEqual([
      'k:release',
      'k:capture',
    ]);
  });

  it('resolve sends no idempotency key (read-like, ledger does not want one)', async () => {
    handler = reply(200, { accountId: 'a', ownerId: 'o' });
    await client().resolveByEmail('bob@example.com', 'EUR', ctx);
    expect(seen[0].headers['idempotency-key']).toBeUndefined();
    expect(seen[0].body).toEqual({ email: 'bob@example.com', currency: 'EUR' });
  });
});

describe('LedgerClient: how answers are classified', () => {
  it('a domain 409 is a definite rejection with its code', async () => {
    handler = reply(409, { error: 'HOLD_EXPIRED', message: 'x' });
    expect(
      await client().captureHold(hold.holdId, { toAccountId: 'a' }, 'k', ctx),
    ).toEqual({ kind: 'rejected', status: 409, code: 'HOLD_EXPIRED' });
  });

  it('a busy 409 (Nest "Conflict") is transient, not a rejection', async () => {
    handler = reply(409, { statusCode: 409, error: 'Conflict' });
    expect(await client().placeHold(hold, 'k', ctx)).toMatchObject({
      kind: 'transient',
      reason: 'busy',
    });
  });

  it('5xx and 401 are transient (unknown / our config), never a failure', async () => {
    handler = reply(503);
    expect(await client().placeHold(hold, 'k', ctx)).toMatchObject({
      kind: 'transient',
      reason: 'server_error',
    });
    handler = reply(401, { error: 'Unauthorized' });
    expect(await client().placeHold(hold, 'k', ctx)).toMatchObject({
      kind: 'transient',
      reason: 'unauthorized',
    });
  });

  it('a stalled server is a timeout (unknown outcome)', async () => {
    handler = () => undefined; // never answers
    expect(await client().placeHold(hold, 'k', ctx)).toMatchObject({
      kind: 'transient',
      reason: 'timeout',
    });
  });

  it('a refused connection is a network failure', async () => {
    expect(
      await client({}, 'http://127.0.0.1:1').placeHold(hold, 'k', ctx),
    ).toMatchObject({ kind: 'transient', reason: 'network' });
  });

  it('never follows a redirect with the bearer token', async () => {
    handler = (_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/steal' });
      res.end();
    };
    expect(await client().placeHold(hold, 'k', ctx)).toMatchObject({
      kind: 'transient',
    });
    expect(seen).toHaveLength(1);
  });

  it('a 2xx with an unreadable body is still ok (status decides)', async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.end('not json');
    };
    expect(await client().placeHold(hold, 'k', ctx)).toMatchObject({
      kind: 'ok',
    });
  });
});

describe('LedgerClient: circuit breaker', () => {
  it('opens after consecutive transport failures and stops sending', async () => {
    handler = reply(503);
    const c = client();
    for (let i = 0; i < 3; i++) await c.placeHold(hold, 'k', ctx);
    expect(c.breakerState).toBe('open');
    const before = seen.length;
    const out = await c.placeHold(hold, 'k', ctx);
    expect(out).toMatchObject({ kind: 'transient', reason: 'breaker_open' });
    expect((out as { retryInMs?: number }).retryInMs).toBeGreaterThan(0);
    expect(seen).toHaveLength(before); // nothing was sent
  });

  it('domain rejections prove ledger is alive and never open it', async () => {
    handler = reply(409, { error: 'INSUFFICIENT_FUNDS' });
    const c = client();
    for (let i = 0; i < 10; i++) await c.placeHold(hold, 'k', ctx);
    expect(c.breakerState).toBe('closed');
  });

  it('a successful probe after the open period closes it again', async () => {
    handler = reply(503);
    const c = client();
    for (let i = 0; i < 3; i++) await c.placeHold(hold, 'k', ctx);
    await new Promise((r) => setTimeout(r, 250));
    handler = reply(201, {});
    expect(await c.placeHold(hold, 'k', ctx)).toMatchObject({ kind: 'ok' });
    expect(c.breakerState).toBe('closed');
  });

  it('a failed probe re-opens it', async () => {
    handler = reply(503);
    const c = client();
    for (let i = 0; i < 3; i++) await c.placeHold(hold, 'k', ctx);
    await new Promise((r) => setTimeout(r, 250));
    await c.placeHold(hold, 'k', ctx); // probe, fails
    expect(c.breakerState).toBe('open');
  });
});

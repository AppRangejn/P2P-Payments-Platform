import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { AccessTokenVerifier } from '../../src/auth/access-token.verifier';
import { TicketVerifier } from '../../src/auth/ticket.verifier';
import { LocalTicketStore, TicketStore } from '../../src/realtime/ticket-store';
import { ActivityItemView } from '../../src/events/live-message';
import { LocalFanOut } from '../../src/realtime/fanout';
import { RealtimeServer } from '../../src/realtime/realtime.server';
import { TestSocket } from '../support/ws-client';
import {
  TestIssuer,
  USER_A,
  USER_B,
  USER_C,
  signTicket,
} from '../support/tokens';

const item = (id: string): ActivityItemView => ({
  id,
  type: 'transfer.completed',
  transferId: USER_C,
  billId: null,
  payload: {},
  occurredAt: '2026-12-17T10:00:00.000Z',
});

describe('RealtimeServer (WebSocket)', () => {
  const issuer = new TestIssuer();
  // The BFF signs tickets with its own key pair (never ledger's).
  const bff = new TestIssuer();
  let ticketStore: TicketStore;
  let http: Server;
  let rt: RealtimeServer;
  let fanout: LocalFanOut;
  let url: string;
  let list: jest.Mock;
  const open: TestSocket[] = [];

  async function start(
    config: Record<string, unknown> = {},
    store?: TicketStore,
  ): Promise<void> {
    ticketStore = store ?? new LocalTicketStore();
    http = createServer();
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws`;
    fanout = new LocalFanOut();
    list = jest.fn().mockResolvedValue([]);
    rt = new RealtimeServer(
      {
        httpAdapter: { getHttpServer: () => http },
      } as unknown as HttpAdapterHost,
      new ConfigService({
        WS_AUTH_TIMEOUT_MS: 400,
        WS_MAX_CONNECTIONS_PER_USER: 2,
        WS_MAX_MESSAGES_PER_10S: 6,
        WS_HEARTBEAT_MS: 60000,
        FEED_MAX_PAGE: 2,
        WS_ALLOWED_ORIGINS: 'https://app.example',
        // Raw-token login is off by default; most tests exercise it explicitly.
        WS_TOKEN_AUTH_ENABLED: 'true',
        ...config,
      }),
      new AccessTokenVerifier(issuer.keys),
      { lastId: jest.fn().mockResolvedValue('5'), list } as never,
      fanout,
      new TicketVerifier(bff.keys),
      ticketStore,
    );
    rt.onApplicationBootstrap();
  }

  async function connect(user: string, origin?: string): Promise<TestSocket> {
    const s = await TestSocket.open(url, origin);
    open.push(s);
    s.send({ type: 'auth', token: issuer.sign({ sub: user }) });
    await s.nextMessage(0);
    return s;
  }

  afterEach(async () => {
    open.splice(0).forEach((s) => s.ws.terminate());
    await rt.onApplicationShutdown();
    await new Promise<void>((r) => http.close(() => r()));
  });

  it('authenticates with the first message and answers ready with the feed cursor', async () => {
    await start();
    const s = await connect(USER_A);
    expect(s.messages[0]).toEqual({ type: 'ready', lastActivityId: '5' });
    expect(rt.connectionCount()).toBe(1);
  });

  it('delivers a message only to sockets of the addressed user', async () => {
    await start();
    const a1 = await connect(USER_A);
    const a2 = await connect(USER_A);
    const b = await connect(USER_B);
    await fanout.publish([
      { userId: USER_A, message: { type: 'activity', item: item('9') } },
    ]);
    await a1.nextMessage(1);
    await a2.nextMessage(1);
    expect(a1.messages[1]).toMatchObject({ type: 'activity' });
    // B never sees A's traffic; give it time to (not) arrive.
    await new Promise((r) => setTimeout(r, 150));
    expect(b.messages).toHaveLength(1);
  });

  it.each([
    ['resume before auth', { type: 'resume', afterId: '0' }, 4401],
    ['an invalid token', { type: 'auth', token: 'x.y.z' }, 4401],
    ['an unknown message type', { type: 'subscribe', user: 'x' }, 4400],
    [
      'a non-numeric resume cursor',
      { type: 'resume', afterId: '1; DROP' },
      4400,
    ],
    ['invalid JSON', '{nope', 4400],
    [
      'an unknown field (no smuggling a user id)',
      { type: 'resume', afterId: '0', userId: USER_B },
      4400,
    ],
  ])('closes the socket on %s', async (_n, message, code) => {
    await start();
    const s = await TestSocket.open(url);
    open.push(s);
    s.send(message);
    await expect(s.closed()).resolves.toBe(code);
  });

  it('caps unauthenticated sockets: the flood is closed at once, authenticated users unaffected', async () => {
    await start({ WS_MAX_PENDING_SOCKETS: 2, WS_AUTH_TIMEOUT_MS: 5000 });
    const idle1 = await TestSocket.open(url);
    const idle2 = await TestSocket.open(url);
    open.push(idle1, idle2);
    const idle3 = await TestSocket.open(url);
    open.push(idle3);
    await expect(idle3.closed()).resolves.toBe(4429);
    // Pending slots are freed once sockets authenticate.
    idle1.send({ type: 'auth', token: issuer.sign({ sub: USER_A }) });
    await idle1.nextMessage(0);
    await expect(connect(USER_B)).resolves.toBeDefined();
  });

  it('caps unauthenticated sockets per remote address', async () => {
    await start({ WS_MAX_PENDING_PER_IP: 1, WS_AUTH_TIMEOUT_MS: 5000 });
    const first = await TestSocket.open(url);
    open.push(first);
    const second = await TestSocket.open(url);
    open.push(second);
    await expect(second.closed()).resolves.toBe(4429);
    expect(first.closeCode).toBeUndefined();
  });

  describe('ticket authentication (ADR 0011)', () => {
    async function ticketLogin(ticket: string): Promise<TestSocket> {
      const s = await TestSocket.open(url);
      open.push(s);
      s.send({ type: 'auth', ticket });
      return s;
    }

    it("a valid ticket authenticates and the socket gets that user's feed cursor", async () => {
      await start();
      const s = await ticketLogin(signTicket(bff, USER_A));
      await expect(s.nextMessage(0)).resolves.toMatchObject({
        type: 'ready',
        lastActivityId: '5',
      });
    });

    it('the SAME ticket twice: the second socket is refused (4401)', async () => {
      await start();
      const ticket = signTicket(bff, USER_A);
      const first = await ticketLogin(ticket);
      await first.nextMessage(0);
      const second = await ticketLogin(ticket);
      await expect(second.closed()).resolves.toBe(4401);
    });

    it.each([
      [
        'signed by another key (forged)',
        () => signTicket(new TestIssuer(), USER_A),
      ],
      ["signed with ledger's key", () => signTicket(issuer, USER_A)],
      ['expired', () => signTicket(bff, USER_A, { expiresIn: -5 })],
      [
        'for another audience',
        () => signTicket(bff, USER_A, { audience: 'p2p-api' }),
      ],
      [
        'from another issuer',
        () => signTicket(bff, USER_A, { issuer: 'ledger-service' }),
      ],
      [
        'living longer than a minute',
        () => signTicket(bff, USER_A, { expiresIn: 3600 }),
      ],
      [
        'with a dead session',
        () => signTicket(bff, USER_A, { sessionExpIn: -1 }),
      ],
      ['with a non-UUID subject', () => signTicket(bff, 'admin')],
      ['with a short jti', () => signTicket(bff, USER_A, { jti: 'a' })],
    ])('a ticket %s is refused (4401)', async (_name, make) => {
      await start();
      const s = await ticketLogin(make());
      await expect(s.closed()).resolves.toBe(4401);
    });

    it('an access token is not a ticket, and a ticket is not an access token', async () => {
      await start();
      const asTicket = await ticketLogin(issuer.sign({ sub: USER_A }));
      await expect(asTicket.closed()).resolves.toBe(4401);
      const s = await TestSocket.open(url);
      open.push(s);
      s.send({ type: 'auth', token: signTicket(bff, USER_A) });
      await expect(s.closed()).resolves.toBe(4401);
    });

    it('fails closed when the single-use store is unavailable', async () => {
      await start(
        {},
        { consume: jest.fn().mockRejectedValue(new Error('redis down')) },
      );
      const s = await ticketLogin(signTicket(bff, USER_A));
      await expect(s.closed()).resolves.toBe(4401);
    });

    it('with WS_TOKEN_AUTH_ENABLED=false a raw access token is refused but a ticket works', async () => {
      await start({ WS_TOKEN_AUTH_ENABLED: 'false' });
      const raw = await TestSocket.open(url);
      open.push(raw);
      raw.send({ type: 'auth', token: issuer.sign({ sub: USER_A }) });
      await expect(raw.closed()).resolves.toBe(4401);
      const s = await ticketLogin(signTicket(bff, USER_A));
      await expect(s.nextMessage(0)).resolves.toMatchObject({ type: 'ready' });
    });

    it("a ticket never delivers another user's pushes", async () => {
      await start();
      const a = await ticketLogin(signTicket(bff, USER_A));
      await a.nextMessage(0);
      await fanout.publish([
        { userId: USER_B, message: { type: 'balance.changed' } as never },
      ]);
      await new Promise((r) => setTimeout(r, 100));
      expect(a.messages).toHaveLength(1);
    });

    it('two auth frames sent back to back register the socket once; the second is a protocol error', async () => {
      await start();
      const s = await TestSocket.open(url);
      open.push(s);
      s.send({ type: 'auth', ticket: signTicket(bff, USER_A) });
      s.send({ type: 'auth', ticket: signTicket(bff, USER_B) });
      await expect(s.closed()).resolves.toBe(4400);
      await new Promise((r) => setTimeout(r, 100));
      expect(rt.connectionCount()).toBe(0);
    });

    it('both credentials in one message, or none, is a protocol error (4400)', async () => {
      await start();
      for (const msg of [
        { type: 'auth', ticket: signTicket(bff, USER_A), token: 'x.y.z' },
        { type: 'auth' },
      ]) {
        const s = await TestSocket.open(url);
        open.push(s);
        s.send(msg);
        await expect(s.closed()).resolves.toBe(4400);
      }
    });
  });

  it('closes a socket that does not authenticate in time (4401)', async () => {
    await start();
    const s = await TestSocket.open(url);
    open.push(s);
    await expect(s.closed()).resolves.toBe(4401);
  });

  it('refuses binary frames (4400) and oversized frames (1009)', async () => {
    await start();
    const bin = await TestSocket.open(url);
    open.push(bin);
    bin.sendBinary(Buffer.from([1, 2, 3]));
    await expect(bin.closed()).resolves.toBe(4400);
    const big = await TestSocket.open(url);
    open.push(big);
    big.send(JSON.stringify({ type: 'auth', token: 'a'.repeat(5000) }));
    await expect(big.closed()).resolves.toBe(1009);
  });

  it('enforces a per-socket message rate (4429)', async () => {
    await start();
    const s = await connect(USER_A);
    for (let i = 0; i < 8; i++) s.send({ type: 'ping' });
    await expect(s.closed()).resolves.toBe(4429);
  });

  it('limits concurrent connections per user (4403) without affecting others', async () => {
    await start();
    await connect(USER_A);
    await connect(USER_A);
    const third = await TestSocket.open(url);
    open.push(third);
    third.send({ type: 'auth', token: issuer.sign({ sub: USER_A }) });
    await expect(third.closed()).resolves.toBe(4403);
    await expect(connect(USER_B)).resolves.toBeDefined();
  });

  it('rejects a browser origin that is not allowed; accepts allowed and absent origins', async () => {
    await start();
    await expect(TestSocket.open(url, 'https://evil.example')).rejects.toThrow(
      /403/,
    );
    await expect(connect(USER_A, 'https://app.example')).resolves.toBeDefined();
    await expect(connect(USER_B)).resolves.toBeDefined();
  });

  it('resume replays rows for the TOKEN user only, paged, with hasMore', async () => {
    await start();
    const s = await connect(USER_A);
    list.mockResolvedValueOnce([item('6'), item('7')]);
    s.send({ type: 'resume', afterId: '5' });
    const replay = await s.nextMessage(1);
    expect(list).toHaveBeenCalledWith({ userId: USER_A, after: '5', limit: 2 });
    expect(replay).toEqual({
      type: 'replay',
      items: [item('6'), item('7')],
      hasMore: true,
    });
  });

  it('live pushes arriving during a replay are held and de-duplicated by feed id', async () => {
    await start();
    const s = await connect(USER_A);
    let release!: (rows: ActivityItemView[]) => void;
    list.mockReturnValueOnce(new Promise((r) => (release = r)));
    s.send({ type: 'resume', afterId: '5' });
    await new Promise((r) => setTimeout(r, 50));
    // 7 is also in the replay (duplicate); 8 is genuinely newer.
    await fanout.publish([
      { userId: USER_A, message: { type: 'activity', item: item('7') } },
      { userId: USER_A, message: { type: 'activity', item: item('8') } },
    ]);
    release([item('6'), item('7')]);
    await s.until(() => s.messages.length >= 3);
    await new Promise((r) => setTimeout(r, 100));
    expect(s.messages.slice(1).map((m) => m.type)).toEqual([
      'replay',
      'activity',
    ]);
    expect((s.messages[2].item as ActivityItemView).id).toBe('8');
  });

  it('closes the socket when the token expires (client reconnects and resumes)', async () => {
    await start();
    const s = await TestSocket.open(url);
    open.push(s);
    s.send({
      type: 'auth',
      token: issuer.sign({ sub: USER_A }, { expiresIn: 1 }),
    });
    await s.nextMessage(0);
    await expect(s.closed()).resolves.toBe(4401);
    await new Promise((r) => setTimeout(r, 50));
    expect(rt.connectionCount()).toBe(0);
  });

  it('answers ping with pong and forgets the user when the last socket closes', async () => {
    await start();
    const s = await connect(USER_A);
    s.send({ type: 'ping' });
    await expect(s.nextMessage(1)).resolves.toEqual({ type: 'pong' });
    s.ws.close();
    await s.closed();
    await new Promise((r) => setTimeout(r, 50));
    expect(rt.connectionCount()).toBe(0);
  });
});

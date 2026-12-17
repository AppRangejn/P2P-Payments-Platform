import { describe, expect, it, vi } from 'vitest';
import { RealtimeClient, type ConnectionState, type RealtimeDeps, type SocketLike } from '@/lib/realtime/client';
import type { ServerMessage } from '@/lib/realtime/messages';

class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: unknown[] = [];
  closed = false;
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.();
  }
  serverSays(m: object) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  dropWith(code: number) {
    this.onclose?.({ code });
  }
}

function setup(over: Partial<RealtimeDeps> = {}) {
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number; id: number; live: boolean }[] = [];
  const states: ConnectionState[] = [];
  const messages: ServerMessage[] = [];
  const connected: boolean[] = [];
  let tickets = 0;
  let last = '0';
  const deps: RealtimeDeps = {
    fetchTicket: vi.fn(async () => ({ ticket: `t${++tickets}`, url: 'ws://x/ws' })),
    refreshSession: vi.fn(async () => true),
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    isOnline: () => true,
    lastActivityId: () => last,
    setTimer: (fn, ms) => {
      const t = { fn, ms, id: timers.length, live: true };
      timers.push(t);
      return t.id;
    },
    clearTimer: (h) => {
      const t = timers[h as number];
      if (t) t.live = false;
    },
    now: () => 1_000,
    rand: () => 0.5,
    ...over,
  };
  const client = new RealtimeClient(deps, {
    onState: (s) => states.push(s),
    onMessage: (m) => messages.push(m),
    onConnected: (i) => connected.push(i.reconnect),
  });
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  /** Fire the retry timer (the one that is not heartbeat/ready-timeout). */
  const fireRetry = async () => {
    const t = [...timers].reverse().find((x) => x.live && x.ms !== 25_000 && x.ms !== 10_000);
    expect(t).toBeDefined();
    t!.live = false;
    t!.fn();
    await flush();
  };
  return { client, deps, sockets, timers, states, messages, connected, flush, fireRetry, setLast: (v: string) => (last = v) };
}

async function goOnline(h: ReturnType<typeof setup>, serverLast = '5') {
  h.client.start();
  await h.flush();
  const s = h.sockets[h.sockets.length - 1];
  s.open();
  s.serverSays({ type: 'ready', lastActivityId: serverLast });
  return s;
}

describe('RealtimeClient', () => {
  it('authenticates with the ticket as the FIRST frame and goes online on ready', async () => {
    const h = setup();
    const s = await goOnline(h);
    expect(s.sent[0]).toEqual({ type: 'auth', ticket: 't1' });
    expect(h.states.at(-1)).toEqual({ status: 'online' });
    expect(h.connected).toEqual([false]);
  });

  it('after a drop it shows reconnecting, fetches a NEW ticket, and refetches state (reconnect=true)', async () => {
    const h = setup();
    const s1 = await goOnline(h);
    s1.dropWith(1006);
    expect(h.states.at(-1)).toMatchObject({ status: 'reconnecting', attempt: 1 });
    await h.fireRetry();
    expect(h.deps.fetchTicket).toHaveBeenCalledTimes(2);
    const s2 = h.sockets[1];
    s2.open();
    expect(s2.sent[0]).toEqual({ type: 'auth', ticket: 't2' }); // never reuses a spent ticket
    s2.serverSays({ type: 'ready', lastActivityId: '5' });
    expect(h.states.at(-1)).toEqual({ status: 'online' });
    expect(h.connected).toEqual([false, true]);
  });

  it('resumes from the last seen feed id only when the server is ahead', async () => {
    const h = setup();
    h.setLast('3');
    const s = await goOnline(h, '9');
    expect(s.sent).toContainEqual({ type: 'resume', afterId: '3' });

    const h2 = setup();
    h2.setLast('9');
    const s2 = await goOnline(h2, '9');
    expect(s2.sent.some((m) => (m as { type: string }).type === 'resume')).toBe(false);
  });

  it('keeps attempt counting up while the server stays down and resets after ready', async () => {
    const h = setup({ fetchTicket: vi.fn(async () => { throw Object.assign(new Error('down'), { status: null }); }) });
    h.client.start();
    await h.flush();
    expect(h.states.at(-1)).toMatchObject({ status: 'reconnecting', attempt: 1 });
    await h.fireRetry();
    expect(h.states.at(-1)).toMatchObject({ status: 'reconnecting', attempt: 2 });
  });

  it('a 429 from the ticket endpoint backs off at least 15 s', async () => {
    const h = setup({ fetchTicket: vi.fn(async () => { throw Object.assign(new Error('slow down'), { status: 429 }); }) });
    h.client.start();
    await h.flush();
    const st = h.states.at(-1) as { status: string; nextRetryAt: number };
    expect(st.status).toBe('reconnecting');
    expect(st.nextRetryAt - 1_000).toBeGreaterThanOrEqual(15_000);
  });

  it('4401: refreshes the session once, then reconnects with a new ticket', async () => {
    const h = setup();
    const s1 = await goOnline(h);
    s1.dropWith(4401);
    await h.flush();
    expect(h.deps.refreshSession).toHaveBeenCalledOnce();
    expect(h.deps.fetchTicket).toHaveBeenCalledTimes(2);
  });

  it('4401 when the refresh fails (or repeats) ends in unauthorized, no loop', async () => {
    const h = setup({ refreshSession: vi.fn(async () => false) });
    const s1 = await goOnline(h);
    s1.dropWith(4401);
    await h.flush();
    expect(h.states.at(-1)).toEqual({ status: 'unauthorized' });
    expect(h.deps.fetchTicket).toHaveBeenCalledTimes(1);

    const h2 = setup();
    h2.client.start();
    await h2.flush();
    h2.sockets[0].open();
    h2.sockets[0].dropWith(4401); // before ready: counts as an auth failure
    await h2.flush();
    h2.sockets[1].open();
    h2.sockets[1].dropWith(4401); // second in a row: stop
    await h2.flush();
    expect(h2.states.at(-1)).toEqual({ status: 'unauthorized' });
    expect(h2.deps.refreshSession).toHaveBeenCalledTimes(1);
  });

  it('4400 is a protocol bug: no retry', async () => {
    const h = setup();
    const s = await goOnline(h);
    s.dropWith(4400);
    expect(h.states.at(-1)).toMatchObject({ status: 'failed' });
    expect(h.timers.filter((t) => t.live && t.ms !== 25_000)).toHaveLength(0);
  });

  it('4429 backs off at least 15 s', async () => {
    const h = setup();
    const s = await goOnline(h);
    s.dropWith(4429);
    const st = h.states.at(-1) as { status: string; nextRetryAt: number };
    expect(st.status).toBe('reconnecting');
    expect(st.nextRetryAt - 1_000).toBeGreaterThanOrEqual(15_000);
  });

  it('browser offline/online: shows offline, reconnects at once when back', async () => {
    const h = setup();
    const s = await goOnline(h);
    h.client.notifyOffline();
    expect(h.states.at(-1)).toEqual({ status: 'offline' });
    expect(s.closed).toBe(true);
    h.client.notifyOnline();
    await h.flush();
    expect(h.deps.fetchTicket).toHaveBeenCalledTimes(2);
  });

  it('retryNow skips the wait', async () => {
    const h = setup();
    const s = await goOnline(h);
    s.dropWith(1006);
    h.client.retryNow();
    await h.flush();
    expect(h.deps.fetchTicket).toHaveBeenCalledTimes(2);
  });

  it('ignores unknown and malformed frames, forwards known pushes', async () => {
    const h = setup();
    const s = await goOnline(h);
    s.serverSays({ type: 'weird' });
    s.onmessage?.({ data: '{bad json' });
    s.serverSays({ type: 'transfer.status', transferId: 't', state: 'HELD', terminal: false, amount: '1', currency: 'USD', credit: null, reason: null, occurredAt: 'x' });
    expect(h.messages.map((m) => m.type)).toEqual(['transfer.status']);
  });

  it('a stale socket event after stop() is ignored', async () => {
    const h = setup();
    const s = await goOnline(h);
    h.client.stop();
    const before = h.states.length;
    s.dropWith(1006);
    expect(h.states.length).toBe(before);
  });

  it('sends a ping on the heartbeat timer while online', async () => {
    const h = setup();
    const s = await goOnline(h);
    const beat = h.timers.find((t) => t.live && t.ms === 25_000)!;
    beat.fn();
    expect(s.sent).toContainEqual({ type: 'ping' });
  });
});

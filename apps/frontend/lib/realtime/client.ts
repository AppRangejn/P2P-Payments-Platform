import { backoffDelay } from '../backoff';
import { compareIds } from './stores';
import { parseServerMessage, type ServerMessage } from './messages';

/**
 * WebSocket session manager (framework-free so it is unit-testable).
 *
 * Flow: POST /realtime/ticket -> open socket -> first frame {type:'auth',
 * ticket} -> server `ready{lastActivityId}` -> optional `resume` from the last
 * feed id the UI has seen -> live pushes. A ticket is single use and lives
 * 30 s, so EVERY (re)connect asks for a fresh one (ADR 0011).
 */

export type ConnectionState =
  | { status: 'connecting' }
  | { status: 'online' }
  | { status: 'reconnecting'; attempt: number; nextRetryAt: number }
  | { status: 'offline' }
  | { status: 'unauthorized' }
  | { status: 'failed'; reason: string };

export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(code?: number): void;
}

export interface RealtimeDeps {
  fetchTicket(): Promise<{ ticket: string; url: string }>;
  /** Renew the cookie session; false when it cannot be renewed. */
  refreshSession(): Promise<boolean>;
  createSocket(url: string): SocketLike;
  isOnline(): boolean;
  /** Highest feed id the UI already has ("0" when none). */
  lastActivityId(): string;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  now(): number;
  rand(): number;
}

export interface RealtimeHandlers {
  onState(state: ConnectionState): void;
  onMessage(msg: ServerMessage): void;
  /** After every successful (re)connect: refetch state, do not trust missed pushes. */
  onConnected(info: { reconnect: boolean }): void;
}

const HEARTBEAT_MS = 25_000;
const READY_TIMEOUT_MS = 10_000;
/** Too many connections / rate limited: back off harder than for a network drop. */
const THROTTLED_MIN_DELAY_MS = 15_000;

export class RealtimeClient {
  private socket: SocketLike | null = null;
  private attempt = 0;
  private stopped = true;
  private everConnected = false;
  private consecutiveAuthFailures = 0;
  private retryTimer: unknown = null;
  private heartbeat: unknown = null;
  private readyTimer: unknown = null;
  /** Bumped on every connect so stale async results/callbacks are ignored. */
  private generation = 0;

  constructor(
    private readonly deps: RealtimeDeps,
    private readonly handlers: RealtimeHandlers,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    this.teardown();
    this.clearRetry();
  }

  /** The browser reports connectivity again: do not wait for the timer. */
  notifyOnline(): void {
    if (this.stopped) return;
    if (this.socket === null) this.retryNow();
  }

  notifyOffline(): void {
    if (this.stopped) return;
    this.generation++;
    this.teardown();
    this.clearRetry();
    this.handlers.onState({ status: 'offline' });
  }

  /** "Retry now" button. */
  retryNow(): void {
    if (this.stopped) return;
    this.clearRetry();
    this.generation++;
    this.teardown();
    void this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    if (!this.deps.isOnline()) {
      this.handlers.onState({ status: 'offline' });
      return;
    }
    const gen = ++this.generation;
    if (this.attempt === 0) this.handlers.onState({ status: 'connecting' });

    let ticket: { ticket: string; url: string };
    try {
      ticket = await this.deps.fetchTicket();
    } catch (err) {
      if (gen !== this.generation) return;
      if ((err as { status?: number | null }).status === 401) {
        this.handlers.onState({ status: 'unauthorized' });
        return;
      }
      // 429 on the ticket endpoint: slow down instead of hammering it.
      this.scheduleRetry((err as { status?: number | null }).status === 429 ? THROTTLED_MIN_DELAY_MS : 0);
      return;
    }
    if (gen !== this.generation) return;

    const socket = this.deps.createSocket(ticket.url);
    this.socket = socket;
    socket.onopen = () => {
      if (gen !== this.generation) return;
      socket.send(JSON.stringify({ type: 'auth', ticket: ticket.ticket }));
      // The server must answer `ready`; otherwise the socket is half-dead.
      this.readyTimer = this.deps.setTimer(() => {
        if (gen === this.generation) socket.close();
      }, READY_TIMEOUT_MS);
    };
    socket.onmessage = (ev) => {
      if (gen !== this.generation) return;
      const msg = parseServerMessage(ev.data);
      if (msg === null) return; // unknown / malformed: ignored
      if (msg.type === 'ready') this.onReady(msg.lastActivityId, socket);
      else this.handlers.onMessage(msg);
    };
    socket.onclose = (ev) => {
      if (gen !== this.generation) return;
      this.onClosed(ev.code);
    };
    socket.onerror = () => {
      // `close` always follows; nothing to do here.
    };
  }

  private onReady(serverLast: string, socket: SocketLike): void {
    this.clearReadyTimer();
    this.attempt = 0;
    this.consecutiveAuthFailures = 0;
    const reconnect = this.everConnected;
    this.everConnected = true;
    this.handlers.onState({ status: 'online' });
    // Catch up on feed rows we missed: the server replays everything after our cursor.
    const mine = this.deps.lastActivityId();
    if (mine !== '0' && compareIds(mine, serverLast) < 0) {
      socket.send(JSON.stringify({ type: 'resume', afterId: mine }));
    }
    this.armHeartbeat(socket);
    this.handlers.onConnected({ reconnect });
  }

  private armHeartbeat(socket: SocketLike): void {
    this.heartbeat = this.deps.setTimer(() => {
      if (this.socket !== socket) return;
      try {
        socket.send(JSON.stringify({ type: 'ping' }));
      } catch {
        return; // close handler will follow
      }
      this.armHeartbeat(socket);
    }, HEARTBEAT_MS);
  }

  private onClosed(code: number): void {
    this.teardown();
    if (this.stopped) return;
    switch (code) {
      case 4400:
        // Protocol error = a bug on our side; retrying would repeat it.
        this.handlers.onState({ status: 'failed', reason: 'protocol' });
        return;
      case 4401:
        void this.onUnauthorized();
        return;
      case 4403:
      case 4429:
        this.scheduleRetry(THROTTLED_MIN_DELAY_MS);
        return;
      default:
        this.scheduleRetry();
    }
  }

  private async onUnauthorized(): Promise<void> {
    this.consecutiveAuthFailures++;
    const gen = this.generation;
    // One renewal per failure, at most two in a row: no refresh/4401 loop.
    if (this.consecutiveAuthFailures <= 1 && (await this.deps.refreshSession())) {
      if (gen === this.generation && !this.stopped) void this.connect();
      return;
    }
    if (gen === this.generation) this.handlers.onState({ status: 'unauthorized' });
  }

  private scheduleRetry(minDelayMs = 0): void {
    if (this.stopped) return;
    this.attempt++;
    const delay = Math.max(minDelayMs, backoffDelay(this.attempt, undefined, this.deps.rand));
    this.handlers.onState({
      status: 'reconnecting',
      attempt: this.attempt,
      nextRetryAt: this.deps.now() + delay,
    });
    this.retryTimer = this.deps.setTimer(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
  }

  private teardown(): void {
    this.clearReadyTimer();
    if (this.heartbeat !== null) this.deps.clearTimer(this.heartbeat);
    this.heartbeat = null;
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      try {
        s.close();
      } catch {
        // already closed
      }
    }
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) this.deps.clearTimer(this.retryTimer);
    this.retryTimer = null;
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) this.deps.clearTimer(this.readyTimer);
    this.readyTimer = null;
  }
}

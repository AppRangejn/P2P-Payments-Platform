import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { RawData, WebSocket, WebSocketServer } from 'ws';
import { ActivityRepository } from '../activity/activity.repository';
import { AccessTokenVerifier, AuthUser } from '../auth/access-token.verifier';
import { LiveMessage } from '../events/live-message';
import { wsConnections, wsPushed } from '../observability/metrics';
import { FANOUT } from './realtime.tokens';
import { FanOut } from './fanout';
import { CLOSE, parseClientMessage } from './protocol';

/** Frames above this are refused by `ws` itself (closes with 1009). */
const MAX_PAYLOAD_BYTES = 4096;
/** A client that cannot keep up is dropped instead of buffering without bound. */
const MAX_BUFFERED_BYTES = 1_000_000;
const MAX_REPLAY_BUFFER = 1000;
const RATE_WINDOW_MS = 10_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

interface Client {
  ws: WebSocket;
  user?: AuthUser;
  alive: boolean;
  /** Live messages held back while the replay / `ready` reply is in flight. */
  holding: boolean;
  held: LiveMessage[];
  windowStart: number;
  windowCount: number;
  ip?: string;
  authTimer?: NodeJS.Timeout;
  expiryTimer?: NodeJS.Timeout;
}

/**
 * WebSocket endpoint `/ws` (ADR 0009). Sockets are unauthenticated until the
 * first message `{type:'auth', token}` is verified (tokens never travel in
 * the URL); a socket that does not authenticate within WS_AUTH_TIMEOUT_MS is
 * closed. A verified user only ever receives messages addressed to their own
 * id: the id comes from the token, never from a client message.
 */
@Injectable()
export class RealtimeServer
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger('RealtimeServer');
  private wss?: WebSocketServer;
  private heartbeat?: NodeJS.Timeout;
  private readonly byUser = new Map<string, Set<Client>>();
  private readonly clients = new Set<Client>();

  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly authTimeoutMs: number;
  private readonly maxPerUser: number;
  private readonly maxPending: number;
  private readonly maxPendingPerIp: number;
  private readonly maxMessages: number;
  private readonly heartbeatMs: number;
  private readonly pageSize: number;

  constructor(
    private readonly adapterHost: HttpAdapterHost,
    config: ConfigService,
    private readonly verifier: AccessTokenVerifier,
    private readonly repo: ActivityRepository,
    @Inject(FANOUT) private readonly fanout: FanOut,
  ) {
    this.allowedOrigins = new Set(
      String(config.get('WS_ALLOWED_ORIGINS') ?? '')
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    );
    this.authTimeoutMs = Number(config.get('WS_AUTH_TIMEOUT_MS') ?? 5000);
    this.maxPerUser = Number(config.get('WS_MAX_CONNECTIONS_PER_USER') ?? 5);
    this.maxPending = Number(config.get('WS_MAX_PENDING_SOCKETS') ?? 200);
    this.maxPendingPerIp = Number(config.get('WS_MAX_PENDING_PER_IP') ?? 20);
    this.maxMessages = Number(config.get('WS_MAX_MESSAGES_PER_10S') ?? 20);
    this.heartbeatMs = Number(config.get('WS_HEARTBEAT_MS') ?? 30000);
    this.pageSize = Number(config.get('FEED_MAX_PAGE') ?? 100);
  }

  onApplicationBootstrap(): void {
    this.fanout.setDeliver((userId, message) => this.deliver(userId, message));
    this.wss = new WebSocketServer({
      server: this.adapterHost.httpAdapter.getHttpServer(),
      path: '/ws',
      maxPayload: MAX_PAYLOAD_BYTES,
      // Cross-site WebSocket hijacking guard: a browser always sends Origin.
      // No Origin = not a browser (still has to authenticate).
      verifyClient: (
        { origin }: { origin: string },
        done: (ok: boolean, code?: number, message?: string) => void,
      ) =>
        !origin || this.allowedOrigins.has(origin)
          ? done(true)
          : done(false, 403, 'Forbidden'),
    });
    this.wss.on('connection', (ws, req) =>
      this.onConnection(ws, req.socket.remoteAddress),
    );
    this.heartbeat = setInterval(() => this.beat(), this.heartbeatMs);
    this.heartbeat.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const c of this.clients) c.ws.close(1001, 'server shutting down');
    await new Promise<void>((resolve) =>
      this.wss ? this.wss.close(() => resolve()) : resolve(),
    );
    await this.fanout.close();
  }

  /** Test/ops visibility: sockets of authenticated users on this instance. */
  connectionCount(): number {
    let n = 0;
    for (const set of this.byUser.values()) n += set.size;
    return n;
  }

  /** Open sockets that have not authenticated yet (optionally from one address). */
  private pendingCount(ip?: string): number {
    let n = 0;
    for (const c of this.clients) {
      // A socket that is already closing no longer holds anything.
      if (
        !c.user &&
        c.ws.readyState === WebSocket.OPEN &&
        (ip === undefined || c.ip === ip)
      ) {
        n++;
      }
    }
    return n;
  }

  // ── connection lifecycle ─────────────────────────────────────────────

  private onConnection(ws: WebSocket, ip?: string): void {
    const client: Client = {
      ws,
      ip,
      alive: true,
      holding: false,
      held: [],
      windowStart: Date.now(),
      windowCount: 0,
    };
    this.clients.add(client);
    if (
      this.pendingCount() > this.maxPending ||
      this.pendingCount(ip) > this.maxPendingPerIp
    ) {
      // Unauthenticated sockets are the cheapest thing to flood with.
      this.close(client, CLOSE.RATE_LIMITED, 'too many pending sockets');
      return;
    }
    client.authTimer = setTimeout(() => {
      if (!client.user) this.close(client, CLOSE.UNAUTHORIZED, 'auth timeout');
    }, this.authTimeoutMs);

    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (data, isBinary) => {
      this.onMessage(client, data, isBinary).catch((err) => {
        this.logger.warn(`socket handler failed: ${String(err)}`);
        this.close(client, 1011, 'internal error');
      });
    });
    ws.on('close', () => this.onClose(client));
    ws.on('error', () => undefined); // 'close' follows; nothing else to do
  }

  private onClose(client: Client): void {
    clearTimeout(client.authTimer);
    clearTimeout(client.expiryTimer);
    this.clients.delete(client);
    const userId = client.user?.userId;
    if (!userId) return;
    const set = this.byUser.get(userId);
    set?.delete(client);
    wsConnections.dec();
    if (set && set.size === 0) {
      this.byUser.delete(userId);
      this.fanout
        .unsubscribe(userId)
        // A socket may have connected while the unsubscribe was in flight.
        .then(() =>
          this.byUser.has(userId) ? this.fanout.subscribe(userId) : undefined,
        )
        .catch((e) => this.logger.warn(`unsubscribe failed: ${String(e)}`));
    }
  }

  private close(client: Client, code: number, reason: string): void {
    // `ws` validates the code range; the reason is a short fixed string.
    client.ws.close(code, reason);
  }

  private beat(): void {
    for (const c of this.clients) {
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }

  // ── client messages ──────────────────────────────────────────────────

  private async onMessage(
    client: Client,
    data: RawData,
    isBinary: boolean,
  ): Promise<void> {
    const now = Date.now();
    if (now - client.windowStart >= RATE_WINDOW_MS) {
      client.windowStart = now;
      client.windowCount = 0;
    }
    if (++client.windowCount > this.maxMessages) {
      return this.close(client, CLOSE.RATE_LIMITED, 'rate limited');
    }
    if (isBinary) return this.close(client, CLOSE.PROTOCOL, 'text only');
    const msg = parseClientMessage(data.toString());
    if (!msg) return this.close(client, CLOSE.PROTOCOL, 'bad message');

    if (msg.type === 'ping') {
      this.send(client, { type: 'pong' });
      return;
    }
    if (msg.type === 'auth') return this.authenticate(client, msg.token);
    // resume
    if (!client.user)
      return this.close(client, CLOSE.UNAUTHORIZED, 'auth first');
    if (client.holding) return; // a replay is in flight; the client waits for it
    await this.replay(client, client.user.userId, msg.afterId);
  }

  private async authenticate(client: Client, token: string): Promise<void> {
    if (client.user)
      return this.close(client, CLOSE.PROTOCOL, 'already authenticated');
    let user: AuthUser;
    try {
      user = this.verifier.verify(token);
    } catch {
      return this.close(client, CLOSE.UNAUTHORIZED, 'unauthorized');
    }
    const set = this.byUser.get(user.userId) ?? new Set<Client>();
    if (set.size >= this.maxPerUser) {
      return this.close(
        client,
        CLOSE.TOO_MANY_CONNECTIONS,
        'too many connections',
      );
    }
    // Register BEFORE the first await: from here on live messages are held,
    // so nothing pushed while `ready` is being prepared is lost.
    client.user = user;
    client.holding = true;
    clearTimeout(client.authTimer);
    set.add(client);
    this.byUser.set(user.userId, set);
    wsConnections.inc();
    // A long-lived socket must not outlive its token: the client reconnects
    // with a fresh one and resumes from its last feed id.
    const ttlMs = user.exp * 1000 - Date.now();
    client.expiryTimer = setTimeout(
      () => this.close(client, CLOSE.UNAUTHORIZED, 'token expired'),
      Math.min(Math.max(ttlMs, 0), MAX_TIMER_MS),
    );
    {
      // Subscribing is idempotent, so it is repeated for every socket: a
      // failure for the first one is repaired by the next. Best effort: without the subscription only cross-instance pushes are
      // lost, and `resume` repairs that; the socket itself stays usable.
      await this.fanout
        .subscribe(user.userId)
        .catch((e) => this.logger.warn(`subscribe failed: ${String(e)}`));
    }
    const lastActivityId = await this.repo.lastId(user.userId);
    this.send(client, { type: 'ready', lastActivityId });
    this.flush(client);
  }

  /** Sends feed rows newer than `afterId`, then releases held live messages. */
  private async replay(
    client: Client,
    userId: string,
    afterId: string,
  ): Promise<void> {
    client.holding = true;
    try {
      const items = await this.repo.list({
        userId,
        after: afterId,
        limit: this.pageSize,
      });
      this.send(client, {
        type: 'replay',
        items,
        hasMore: items.length === this.pageSize,
      });
      const maxId = items.length > 0 ? BigInt(items[items.length - 1].id) : 0n;
      // Held pushes that the replay already covered are dropped (same id).
      client.held = client.held.filter(
        (m) => !(m.type === 'activity' && BigInt(m.item.id) <= maxId),
      );
    } finally {
      this.flush(client);
    }
  }

  private flush(client: Client): void {
    client.holding = false;
    const held = client.held;
    client.held = [];
    for (const m of held) this.send(client, m);
  }

  // ── delivery ─────────────────────────────────────────────────────────

  /** A message for a user, from the local consumer or from another instance. */
  private deliver(userId: string, message: LiveMessage): void {
    for (const client of this.byUser.get(userId) ?? []) {
      if (client.holding) {
        if (client.held.length >= MAX_REPLAY_BUFFER) {
          this.close(client, CLOSE.SLOW_CONSUMER, 'slow consumer');
        } else {
          client.held.push(message);
        }
      } else {
        this.send(client, message);
      }
    }
  }

  private send(client: Client, message: object): void {
    const { ws } = client;
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.close(client, CLOSE.SLOW_CONSUMER, 'slow consumer');
      return;
    }
    ws.send(JSON.stringify(message));
    wsPushed.inc({ kind: (message as { type: string }).type });
  }
}

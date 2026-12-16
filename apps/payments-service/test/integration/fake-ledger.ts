/* eslint-disable @typescript-eslint/no-explicit-any -- request bodies of a test double are untyped on purpose */
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';

/**
 * A stateful stand-in for ledger's internal API with the properties the saga
 * depends on: idempotent commands (same key → stored answer, one effect),
 * deterministic domain errors, and fault injection at the worst moments.
 *
 * `effects` counts REAL effects only (a replay is not an effect), which is
 * what "exactly one hold / capture / release" assertions look at.
 */
export type Route = 'resolve' | 'hold' | 'capture' | 'release';
export type FaultMode =
  /** Connection dies before the command is applied. */
  | 'drop_before'
  /** The command IS applied, then the connection dies (answer lost). */
  | 'drop_after'
  /** The command IS applied, then the answer is delayed past the timeout. */
  | 'stall_after'
  | 'http500'
  /** Nest-style "Account is busy" 409 (no domain code). */
  | 'busy';

interface Fault {
  route: Route;
  mode: FaultMode;
  times: number;
}

type HoldStatus = 'active' | 'captured' | 'released';

interface Stored {
  status: number;
  body: unknown;
}

export class FakeLedger {
  private server!: Server;
  url = '';

  users = new Map<string, { accountId: string; ownerId: string }>();
  holds = new Map<
    string,
    { status: HoldStatus; accountId: string; amount: string; owner: string }
  >();
  effects = { hold: 0, capture: 0, release: 0 };
  /** Every request seen: for asserting retries, keys and bodies. */
  requests: Array<{ route: Route; key?: string; body: any; actor?: string }> =
    [];
  private stored = new Map<string, Stored>();
  private faults: Fault[] = [];

  /** Rejection codes to answer instead of applying, per route. */
  reject: Partial<Record<Route, string>> = {};
  /** Capture answers HOLD_EXPIRED (the hold ran out while we retried). */
  holdExpired = false;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }

  reset(): void {
    this.holds.clear();
    this.stored.clear();
    this.requests = [];
    this.effects = { hold: 0, capture: 0, release: 0 };
    this.faults = [];
    this.reject = {};
    this.holdExpired = false;
  }

  addUser(email: string, accountId: string, ownerId: string): void {
    this.users.set(email, { accountId, ownerId });
  }

  inject(route: Route, mode: FaultMode, times = 1): void {
    this.faults.push({ route, mode, times });
  }

  clearFaults(): void {
    this.faults = [];
  }

  /** Simulates the hold running out inside ledger (expiry job). */
  expireHold(holdId: string): void {
    const h = this.holds.get(holdId);
    if (h && h.status === 'active') h.status = 'released';
  }

  private takeFault(route: Route): FaultMode | undefined {
    const f = this.faults.find((x) => x.route === route && x.times > 0);
    if (!f) return undefined;
    f.times -= 1;
    return f.mode;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = req.url ?? '';
    const key = req.headers['idempotency-key'] as string | undefined;
    const m =
      /^\/internal\/v1\/(accounts\/resolve|holds(?:\/([^/]+)\/(release|capture))?)$/.exec(
        url,
      );
    if (!m) return send(res, 404, { error: 'NOT_FOUND' });
    const route: Route =
      m[1] === 'accounts/resolve'
        ? 'resolve'
        : m[3] === 'release'
          ? 'release'
          : m[3] === 'capture'
            ? 'capture'
            : 'hold';
    const holdId: string | undefined = m[2] ?? body.holdId;
    const actor = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    this.requests.push({ route, key, body, actor });

    const fault = this.takeFault(route);
    if (fault === 'drop_before') return void req.socket.destroy();
    if (fault === 'http500') return send(res, 500, { message: 'boom' });
    if (fault === 'busy') {
      return send(res, 409, { statusCode: 409, error: 'Conflict' });
    }

    // Idempotency: a stored answer is replayed with NO new effect. A key
    // reused for a different body is a 422, like the real ledger.
    const fingerprint = JSON.stringify([route, holdId, body]);
    const storedKey = key ? `${key}` : undefined;
    let answer: Stored;
    if (storedKey && this.stored.has(storedKey + '|' + fingerprint)) {
      answer = this.stored.get(storedKey + '|' + fingerprint) as Stored;
    } else if (
      storedKey &&
      [...this.stored.keys()].some((k) => k.startsWith(storedKey + '|'))
    ) {
      answer = { status: 422, body: { error: 'IDEMPOTENCY_KEY_REUSED' } };
    } else {
      answer = this.apply(route, holdId, body, actor);
      // Only successes are stored (a rolled-back command leaves no trace).
      if (storedKey && answer.status < 300) {
        this.stored.set(storedKey + '|' + fingerprint, answer);
      }
    }

    if (fault === 'drop_after') return void req.socket.destroy();
    if (fault === 'stall_after') return; // never answered; client times out
    send(res, answer.status, answer.body);
  }

  private apply(
    route: Route,
    holdId: string | undefined,
    body: any,
    actor: string | undefined,
  ): Stored {
    const rejected = this.reject[route];
    if (rejected) return { status: 409, body: { error: rejected } };

    if (route === 'resolve') {
      const u = this.users.get(body.email);
      return u
        ? {
            status: 200,
            body: { ...u, currency: body.currency, status: 'active' },
          }
        : { status: 404, body: { statusCode: 404, error: 'Not Found' } };
    }
    if (route === 'hold') {
      if (this.holds.has(body.holdId)) {
        return { status: 409, body: { error: 'HOLD_ALREADY_EXISTS' } };
      }
      this.effects.hold += 1;
      this.holds.set(body.holdId, {
        status: 'active',
        accountId: body.accountId,
        amount: body.amount,
        owner: actor ?? '',
      });
      return { status: 201, body: { holdId: body.holdId, status: 'active' } };
    }
    const hold = holdId ? this.holds.get(holdId) : undefined;
    if (!hold) return { status: 404, body: { error: 'HOLD_NOT_FOUND' } };
    if (route === 'release') {
      if (hold.status === 'captured') {
        return { status: 409, body: { error: 'HOLD_ALREADY_CAPTURED' } };
      }
      if (hold.status === 'active') {
        hold.status = 'released';
        this.effects.release += 1;
      }
      return { status: 200, body: { holdId, status: 'released' } };
    }
    // capture
    if (hold.status === 'captured') {
      return { status: 409, body: { error: 'HOLD_ALREADY_CAPTURED' } };
    }
    if (hold.status === 'released') {
      return { status: 409, body: { error: 'HOLD_NOT_ACTIVE' } };
    }
    if (this.holdExpired) {
      return { status: 409, body: { error: 'HOLD_EXPIRED' } };
    }
    hold.status = 'captured';
    this.effects.capture += 1;
    return { status: 200, body: { holdId, status: 'captured' } };
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

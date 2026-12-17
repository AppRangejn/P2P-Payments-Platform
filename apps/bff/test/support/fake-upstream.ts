import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';

export interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: unknown;
}

export interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Close the socket without answering (simulates a crash / reset). */
  destroy?: boolean;
  /** Delay the answer (ms), to provoke the client timeout. */
  delayMs?: number;
}

export type Handler = (req: Recorded) => Reply | Promise<Reply>;

/** A tiny in-process HTTP server standing in for ledger/payments/notifications. */
export class FakeUpstream {
  readonly requests: Recorded[] = [];
  private server!: Server;
  private handler: Handler = () => ({ status: 404 });
  url = '';

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.serve(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  reply(handler: Handler): void {
    this.handler = handler;
  }

  reset(): void {
    this.requests.length = 0;
    this.handler = () => ({ status: 404 });
  }

  private async serve(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const recorded: Recorded = {
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
      body: raw ? JSON.parse(raw) : undefined,
    };
    this.requests.push(recorded);
    const reply = await this.handler(recorded);
    if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
    if (reply.destroy) {
      req.socket.destroy();
      return;
    }
    res.writeHead(reply.status ?? 200, {
      'Content-Type': 'application/json',
      ...(reply.headers ?? {}),
    });
    res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
  }
}

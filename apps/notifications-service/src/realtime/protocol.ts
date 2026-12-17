/**
 * WebSocket protocol (JSON text frames). The client speaks first and may only
 * send the three messages below; anything else closes the socket. Server
 * messages are `LiveMessage` plus the control messages at the bottom.
 */
export type ClientMessage =
  /** Exactly one credential: a BFF ticket (preferred) or, while enabled, an access token. */
  | { type: 'auth'; ticket: string }
  | { type: 'auth'; token: string }
  /** Replay feed rows with id > afterId (default 0) before/while live. */
  | { type: 'resume'; afterId: string }
  | { type: 'ping' };

const ALLOWED_KEYS: Record<string, readonly string[]> = {
  auth: ['type', 'token', 'ticket'],
  resume: ['type', 'afterId'],
  ping: ['type'],
};

const CURSOR_RE = /^\d{1,18}$/;
/** A real JWT is ~400 bytes; the frame limit is 4 KiB anyway. */
const MAX_TOKEN_LENGTH = 2048;

export function parseClientMessage(raw: string): ClientMessage | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof json !== 'object' || json === null) return undefined;
  const m = json as Record<string, unknown>;
  // Strict like the REST ValidationPipe (`forbidNonWhitelisted`): unknown
  // fields are an error, so a client cannot even try to smuggle a user id.
  const allowed = ALLOWED_KEYS[String(m.type)];
  if (!allowed || Object.keys(m).some((k) => !allowed.includes(k))) {
    return undefined;
  }
  switch (m.type) {
    case 'auth': {
      // Exactly one of `ticket` / `token`.
      const credential = [m.ticket, m.token].filter((v) => v !== undefined);
      const [value] = credential;
      if (
        credential.length !== 1 ||
        typeof value !== 'string' ||
        value.length === 0 ||
        value.length > MAX_TOKEN_LENGTH
      ) {
        return undefined;
      }
      return m.ticket !== undefined
        ? { type: 'auth', ticket: value }
        : { type: 'auth', token: value };
    }
    case 'resume': {
      const after = m.afterId ?? '0';
      return typeof after === 'string' && CURSOR_RE.test(after)
        ? { type: 'resume', afterId: after }
        : undefined;
    }
    case 'ping':
      return { type: 'ping' };
    default:
      return undefined;
  }
}

/** Close codes (4000-4999 are application-defined). */
export const CLOSE = {
  PROTOCOL: 4400,
  UNAUTHORIZED: 4401,
  TOO_MANY_CONNECTIONS: 4403,
  RATE_LIMITED: 4429,
  SLOW_CONSUMER: 4408,
} as const;

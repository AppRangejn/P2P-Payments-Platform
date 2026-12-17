/**
 * Browser-side BFF client. The session lives in httpOnly cookies, so this code
 * never sees a token: it only sends `credentials: 'include'` plus the CSRF
 * header the BFF requires on every non-GET request.
 */

export class BffError extends Error {
  constructor(
    /** HTTP status, or null for a network failure / timeout (outcome unknown). */
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'BffError';
  }
}

export interface BffRequest {
  method?: 'GET' | 'POST';
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

type FetchLike = typeof fetch;

export class BffClient {
  private refreshing: Promise<boolean> | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly fetchImpl: FetchLike = (...a) => fetch(...a),
    /** Called when the session cannot be renewed (go to the login page). */
    private readonly onSessionLost: () => void = () => {},
  ) {}

  async request<T>(path: string, req: BffRequest = {}, retried = false): Promise<T> {
    const method = req.method ?? 'GET';
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        credentials: 'include',
        cache: 'no-store',
        signal: req.signal,
        headers: {
          Accept: 'application/json',
          // CSRF layer 2 (ADR 0010): a cross-site form cannot set this header.
          ...(method !== 'GET' ? { 'X-Requested-With': 'bff' } : {}),
          ...(req.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...req.headers,
        },
        body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      });
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err;
      throw new BffError(null, 'Немає зʼєднання з сервером');
    }

    if (res.status === 401 && !retried && !path.startsWith('/auth/')) {
      // Access cookie expired: renew once (shared by parallel requests), retry once.
      if (await this.refreshOnce()) return this.request<T>(path, req, true);
      this.onSessionLost();
      throw new BffError(401, 'Сесія завершилась');
    }
    if (!res.ok) throw new BffError(res.status, await errorMessage(res));
    if (res.status === 204) return undefined as T;
    try {
      return (await res.json()) as T;
    } catch {
      throw new BffError(502, 'Некоректна відповідь сервера');
    }
  }

  /** Single-flight: N parallel 401s trigger ONE refresh (refresh tokens rotate). */
  refreshOnce(): Promise<boolean> {
    this.refreshing ??= this.fetchImpl(`${this.baseUrl}/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-Requested-With': 'bff' },
    })
      .then((r) => r.ok)
      .catch(() => false)
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }
}

/** Show only the BFF's own `message` text; fall back to a generic line. */
async function errorMessage(res: Response): Promise<string> {
  try {
    const b = (await res.json()) as { message?: unknown };
    if (typeof b.message === 'string') return b.message.slice(0, 300);
    if (Array.isArray(b.message) && typeof b.message[0] === 'string') return b.message[0].slice(0, 300);
  } catch {
    // not JSON
  }
  return res.status === 429
    ? 'Забагато запитів, спробуйте трохи пізніше'
    : `Помилка сервера (${res.status})`;
}

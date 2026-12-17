import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { bffInternalUrl } from './server-env';

/** Failure of a server-side BFF call, rendered by the section's error box. */
export class BffServerError extends Error {
  constructor(
    readonly status: number | null,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Server Component fetch: forwards the browser's cookies to the BFF (the BFF
 * owns the session, ADR 0010). A 401 means the access cookie expired; Server
 * Components cannot set cookies, so the user is sent through the client-side
 * `/session/refresh` page which renews the session and returns here.
 */
export async function bffGet<T>(path: string, returnTo: string): Promise<T> {
  const cookie = cookies()
    .getAll()
    .map((c) => `${c.name}=${encodeURIComponent(c.value)}`)
    .join('; ');
  let res: Response;
  try {
    res = await fetch(`${bffInternalUrl()}${path}`, {
      headers: { Cookie: cookie, Accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new BffServerError(null, 'Сервіс тимчасово недоступний');
  }
  if (res.status === 401) redirect(`/session/refresh?next=${encodeURIComponent(returnTo)}`);
  if (!res.ok) {
    let message = `Помилка сервера (${res.status})`;
    try {
      const b = (await res.json()) as { message?: unknown };
      if (typeof b.message === 'string') message = b.message.slice(0, 300);
    } catch {
      // keep the generic message
    }
    throw new BffServerError(res.status, message);
  }
  return (await res.json()) as T;
}

export type Loaded<T> = { data: T; error: null } | { data: null; error: string };

/**
 * Run a server fetch and turn a BFF failure into a value the page can render
 * as an error box. Anything else (notably Next's redirect signal thrown by
 * `bffGet` on 401) is rethrown untouched.
 */
export async function load<T>(fn: () => Promise<T>): Promise<Loaded<T>> {
  try {
    return { data: await fn(), error: null };
  } catch (e) {
    if (e instanceof BffServerError) return { data: null, error: e.message };
    throw e;
  }
}

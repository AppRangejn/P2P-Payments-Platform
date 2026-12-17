import { NextResponse, type NextRequest } from 'next/server';

const ACCESS_COOKIE = 'bff_at';
/** Pages reachable without a session. */
const PUBLIC = /^\/(login|register|session\/refresh)(\/|$)/;

function origin(url: string | undefined): string | null {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
}

/**
 * Per request: (1) CSP with a fresh nonce, (2) redirect to the session refresh
 * page when the access cookie is gone. The refresh cookie is scoped to /auth
 * on the BFF, so this server never sees it: the client page tries
 * `POST /auth/refresh` and falls back to /login itself. Real authorization is
 * always the BFF's (this is only UX routing).
 */
export function middleware(req: NextRequest) {
  const { pathname, search } = req.nextUrl;

  if (!PUBLIC.test(pathname) && !req.cookies.has(ACCESS_COOKIE)) {
    const url = req.nextUrl.clone();
    url.pathname = '/session/refresh';
    url.search = `?next=${encodeURIComponent(pathname + search)}`;
    return NextResponse.redirect(url);
  }

  const nonce = btoa(crypto.randomUUID());
  const bff = origin(process.env.BFF_PUBLIC_URL) ?? 'http://localhost:3004';
  const ws = origin(process.env.WS_PUBLIC_URL?.replace(/^ws/, 'http')) ?? 'http://localhost:3003';
  const wsOrigin = ws.replace(/^http/, 'ws');
  const dev = process.env.NODE_ENV !== 'production';
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `connect-src 'self' ${bff} ${wsOrigin}${dev ? ' ws://localhost:3000' : ''}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('x-pathname', pathname + search);
  requestHeaders.set('Content-Security-Policy', csp);
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  res.headers.set('Content-Security-Policy', csp);
  return res;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};

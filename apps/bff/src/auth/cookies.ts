import type { CookieOptions, Response } from 'express';

export const ACCESS_COOKIE = 'bff_at';
export const REFRESH_COOKIE = 'bff_rt';
/** The refresh token is only ever sent to the refresh/logout endpoints. */
export const REFRESH_PATH = '/auth';

const FALLBACK_MAX_AGE_MS = 15 * 60 * 1000;

/** Minimal Cookie header parser (no dependency); malformed pairs are skipped. */
export function parseCookies(
  header: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!header || header.length > 8192) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    if (name === '' || name in out) continue; // first one wins, like most servers
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      // not decodable: ignore the cookie
    }
  }
  return out;
}

/**
 * Lifetime of a cookie from the token's own `exp`. The token is NOT verified
 * here (the cookie lifetime is only a hint; every use verifies or forwards
 * the token), so a bad value just falls back to a short default.
 */
export function maxAgeFromToken(token: string, now = Date.now()): number {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as { exp?: unknown };
    if (typeof payload.exp === 'number') {
      const ms = payload.exp * 1000 - now;
      if (ms > 0) return Math.min(ms, 30 * 24 * 3600 * 1000);
    }
  } catch {
    // fall through
  }
  return FALLBACK_MAX_AGE_MS;
}

function base(secure: boolean): CookieOptions {
  // HttpOnly: unreadable by scripts (XSS cannot steal the session).
  // SameSite=Strict: never sent on cross-site requests (CSRF layer 1).
  return { httpOnly: true, secure, sameSite: 'strict' };
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export function setSessionCookies(
  res: Response,
  tokens: TokenPair,
  secure: boolean,
): void {
  res.cookie(ACCESS_COOKIE, tokens.accessToken, {
    ...base(secure),
    path: '/',
    maxAge: maxAgeFromToken(tokens.accessToken),
  });
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
    ...base(secure),
    path: REFRESH_PATH,
    maxAge: maxAgeFromToken(tokens.refreshToken),
  });
}

export function clearSessionCookies(res: Response, secure: boolean): void {
  res.clearCookie(ACCESS_COOKIE, { ...base(secure), path: '/' });
  res.clearCookie(REFRESH_COOKIE, { ...base(secure), path: REFRESH_PATH });
}

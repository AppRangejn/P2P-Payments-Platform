'use client';

import { useEffect } from 'react';
import { useBff } from '@/lib/bff-context';
import { safeNext } from '@/lib/safe-redirect';

/**
 * Landing page when a Server Component found the access cookie missing or
 * expired. Server Components cannot set cookies, so the browser renews the
 * session here (`POST /auth/refresh`, refresh cookie scoped to /auth) and
 * returns to where it was; if that fails, it goes to the login page.
 */
export default function SessionRefreshPage() {
  const bff = useBff();
  useEffect(() => {
    const next = safeNext(new URLSearchParams(window.location.search).get('next'));
    let cancelled = false;
    // Loop guard: if we refreshed a moment ago and a page still got a 401,
    // renewing again will not help; show the login page instead of bouncing.
    const last = Number(sessionStorage.getItem('refreshedAt') ?? 0);
    if (Date.now() - last < 10_000) {
      window.location.replace(`/login?next=${encodeURIComponent(next)}`);
      return;
    }
    bff.refreshOnce().then((ok) => {
      if (cancelled) return;
      if (ok) sessionStorage.setItem('refreshedAt', String(Date.now()));
      window.location.replace(ok ? next : `/login?next=${encodeURIComponent(next)}`);
    });
    return () => {
      cancelled = true;
    };
  }, [bff]);
  return (
    <main>
      <p role="status">Оновлення сесії…</p>
    </main>
  );
}

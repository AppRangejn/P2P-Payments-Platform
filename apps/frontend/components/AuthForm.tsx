'use client';

import { useEffect, useState } from 'react';
import { BffError } from '@/lib/bff-client';
import { useBff } from '@/lib/bff-context';
import { safeNext } from '@/lib/safe-redirect';
import { ErrorBox } from './ErrorBox';

/** Shared login/register form: the BFF sets the httpOnly cookies, JS sees none. */
export function AuthForm({ mode }: { mode: 'login' | 'register' }) {
  const bff = useBff();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Before hydration the form would submit natively (GET => password in the URL).
  // A disabled submit button also blocks implicit submission with Enter.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const login = mode === 'login';

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await bff.request(`/auth/${mode}`, { method: 'POST', body: { email, password } });
      const next = safeNext(new URLSearchParams(window.location.search).get('next'));
      window.location.assign(next);
    } catch (err) {
      const status = err instanceof BffError ? err.status : null;
      setError(
        status === 401
          ? 'Невірний email або пароль'
          : status === 409
            ? 'Такий акаунт уже існує'
            : (err as Error).message,
      );
      setBusy(false);
    }
  }

  return (
    <main style={{ maxWidth: 360 }}>
      <h1>{login ? 'Вхід' : 'Реєстрація'}</h1>
      <form onSubmit={onSubmit}>
        <p>
          <input type="email" placeholder="Email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </p>
        <p>
          <input
            type="password"
            placeholder={login ? 'Пароль' : 'Пароль (мін. 8 символів)'}
            autoComplete={login ? 'current-password' : 'new-password'}
            minLength={login ? 1 : 8}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </p>
        {error && <ErrorBox message={error} />}
        <button type="submit" disabled={busy || !ready}>
          {login ? 'Увійти' : 'Зареєструватись'}
        </button>
      </form>
      <p>
        {login ? (
          <>Немає акаунта? <a href="/register">Зареєструватись</a></>
        ) : (
          <>Вже є акаунт? <a href="/login">Увійти</a></>
        )}
      </p>
    </main>
  );
}

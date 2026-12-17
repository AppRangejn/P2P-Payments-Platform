'use client';

import { useBff } from '@/lib/bff-context';
import { useRealtime } from '@/lib/realtime/RealtimeProvider';
import { ConnectionBadge } from './ConnectionBadge';

export function AppHeader({ role }: { role: string }) {
  const bff = useBff();
  const { connection, retryNow } = useRealtime();

  async function logout() {
    try {
      await bff.request('/auth/logout', { method: 'POST' });
    } finally {
      window.location.assign('/login');
    }
  }

  return (
    <header className="app">
      <nav aria-label="Навігація">
        <a href="/wallets">Гаманці</a>
        <a href="/transfer">Переказ</a>
        <a href="/split">Спліт</a>
        <a href="/activity">Активність</a>
        {role === 'admin' && <a href="/admin">Адмін</a>}
      </nav>
      <ConnectionBadge state={connection} onRetry={retryNow} />
      <button type="button" onClick={logout}>
        Вийти
      </button>
    </header>
  );
}

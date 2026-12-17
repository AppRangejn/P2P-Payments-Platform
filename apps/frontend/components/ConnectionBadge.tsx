'use client';

import { useEffect, useState } from 'react';
import type { ConnectionState } from '@/lib/realtime/client';

const COLORS = {
  green: '#1a7f37',
  amber: '#9a6700',
  grey: '#57606a',
  red: '#cf222e',
} as const;

/** Pure view of the connection state (tested without a socket). */
export function ConnectionBadgeView({
  state,
  now,
  onRetry,
}: {
  state: ConnectionState;
  now: number;
  onRetry: () => void;
}) {
  let color: string = COLORS.grey;
  let text = '';
  let action: React.ReactNode = null;
  switch (state.status) {
    case 'online':
      color = COLORS.green;
      text = 'Наживо';
      break;
    case 'connecting':
      color = COLORS.grey;
      text = 'Підключення…';
      break;
    case 'reconnecting': {
      color = COLORS.amber;
      const sec = Math.max(0, Math.ceil((state.nextRetryAt - now) / 1000));
      text = `Перепідключення за ${sec} с (спроба ${state.attempt})`;
      action = (
        <button type="button" onClick={onRetry} style={{ marginLeft: 8 }}>
          Спробувати зараз
        </button>
      );
      break;
    }
    case 'offline':
      color = COLORS.grey;
      text = 'Офлайн — немає мережі';
      break;
    case 'unauthorized':
      color = COLORS.red;
      text = 'Сесія завершилась';
      action = (
        <a href="/login" style={{ marginLeft: 8 }}>
          Увійти
        </a>
      );
      break;
    case 'failed':
      color = COLORS.red;
      text = 'Помилка живого зʼєднання';
      action = (
        <button type="button" onClick={onRetry} style={{ marginLeft: 8 }}>
          Повторити
        </button>
      );
      break;
  }
  return (
    <span role="status" aria-live="polite" data-status={state.status} style={{ color, fontSize: 14 }}>
      <span aria-hidden="true">● </span>
      {text}
      {action}
    </span>
  );
}

export function ConnectionBadge({
  state,
  onRetry,
}: {
  state: ConnectionState;
  onRetry: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (state.status !== 'reconnecting') return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [state]);
  return <ConnectionBadgeView state={state} now={now} onRetry={onRetry} />;
}

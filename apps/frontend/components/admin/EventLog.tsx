'use client';

import { useState } from 'react';
import { useBff } from '@/lib/bff-context';
import { ErrorBox } from '../ErrorBox';
import { LocalTime } from '../LocalTime';

interface EventEntry {
  eventId: string;
  streamVersion: number;
  type: string;
  occurredAt: string;
  payload: unknown;
  upcastError?: string;
}
interface EventPage {
  accountId: string;
  currency: string;
  events: EventEntry[];
  nextAfter: number | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Event log of one wallet (admin): chronological, keyset-paged by streamVersion. */
export function EventLog() {
  const bff = useBff();
  const [walletId, setWalletId] = useState('');
  const [events, setEvents] = useState<EventEntry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);

  async function fetchPage(after: number | null, append: boolean) {
    const id = walletId.trim();
    if (!UUID.test(id)) return setError('Вкажіть UUID гаманця');
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: '50' });
      if (after !== null) qs.set('after', String(after));
      const page = await bff.request<EventPage>(`/admin/wallets/${id}/events?${qs}`);
      setEvents((cur) => (append ? [...cur, ...page.events] : page.events));
      setNext(page.nextAfter);
      setLoaded(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <section aria-label="Журнал подій гаманця">
      <h2>Журнал подій гаманця</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void fetchPage(null, false);
        }}
      >
        <input aria-label="ID гаманця" size={40} placeholder="UUID гаманця" value={walletId} onChange={(e) => setWalletId(e.target.value)} />{' '}
        <button type="submit" disabled={loading}>
          Показати
        </button>
      </form>
      {error && <ErrorBox message={error} />}
      {loaded && events.length === 0 && <p>Подій немає.</p>}
      {events.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Тип</th>
              <th>Час</th>
              <th>Дані</th>
            </tr>
          </thead>
          <tbody>
            {events.map((ev) => (
              <tr key={ev.eventId}>
                <td>{ev.streamVersion}</td>
                <td>{ev.type}</td>
                <td><LocalTime iso={ev.occurredAt} /></td>
                <td>
                  <code>{JSON.stringify(ev.payload)}</code>
                  {ev.upcastError && <div style={{ color: '#cf222e' }}>{ev.upcastError}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {next !== null && (
        <button type="button" disabled={loading} onClick={() => fetchPage(next, true)}>
          Далі
        </button>
      )}
    </section>
  );
}

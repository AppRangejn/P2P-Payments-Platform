'use client';

import { useState } from 'react';
import { useBff } from '@/lib/bff-context';
import { billStatusLabel, type BillPage } from '@/lib/split';
import { ErrorBox } from '../ErrorBox';

type Role = 'all' | 'initiator' | 'participant';

/** My bills; the role filter and "load more" go through the BFF (cursor paging). */
export function SplitBillList({ initial }: { initial: BillPage }) {
  const bff = useBff();
  const [role, setRole] = useState<Role>('all');
  const [page, setPage] = useState<BillPage>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function fetchPage(r: Role, cursor?: string): Promise<BillPage> {
    const qs = new URLSearchParams({ limit: '20' });
    if (r !== 'all') qs.set('role', r);
    if (cursor) qs.set('cursor', cursor);
    return bff.request<BillPage>(`/split-bills?${qs}`);
  }

  async function run(fn: () => Promise<void>) {
    setLoading(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  const choose = (r: Role) =>
    run(async () => {
      setPage(await fetchPage(r));
      setRole(r);
    });
  const more = () =>
    run(async () => {
      if (!page.nextCursor) return;
      const next = await fetchPage(role, page.nextCursor);
      setPage({
        items: [...page.items, ...next.items],
        nextCursor: next.nextCursor,
      });
    });

  return (
    <section aria-label="Спільні рахунки">
      <div
        role="group"
        aria-label="Фільтр за роллю"
        style={{ display: 'flex', gap: 6 }}
      >
        {(['all', 'initiator', 'participant'] as const).map((r) => (
          <button
            key={r}
            type="button"
            aria-pressed={role === r}
            onClick={() => choose(r)}
            disabled={loading}
          >
            {r === 'all'
              ? 'Усі'
              : r === 'initiator'
                ? 'Створені мною'
                : 'Мені виставлені'}
          </button>
        ))}
      </div>
      {error && <ErrorBox message={error} />}
      {page.items.length === 0 && !loading && <p>Рахунків поки немає.</p>}
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {page.items.map((b) => (
          <li
            key={b.id}
            style={{ borderBottom: '1px solid #eaeef2', padding: '8px 0' }}
          >
            <a href={`/split/${b.id}`}>
              {b.title ?? `Рахунок ${b.id.slice(0, 8)}`}
            </a>{' '}
            <strong>
              {b.total} {b.currency}
            </strong>{' '}
            · {billStatusLabel(b.status)} · сплатили {b.paidCount}/
            {b.participantCount}
            <div style={{ color: '#57606a', fontSize: 12 }}>
              {b.role === 'initiator'
                ? 'Ви створили'
                : `Від ${b.initiatorEmail}`}
            </div>
          </li>
        ))}
      </ul>
      {page.nextCursor && (
        <button type="button" onClick={more} disabled={loading}>
          {loading ? 'Завантаження…' : 'Показати ще'}
        </button>
      )}
    </section>
  );
}

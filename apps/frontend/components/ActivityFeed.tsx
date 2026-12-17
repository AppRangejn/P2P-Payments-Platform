'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { LocalTime } from './LocalTime';
import { useBff } from '@/lib/bff-context';
import { ACTIVITY_TYPES, parseActivityItem, type ActivityItem, type ActivityType } from '@/lib/realtime/messages';
import { useRealtime } from '@/lib/realtime/RealtimeProvider';
import { mergeActivity } from '@/lib/realtime/stores';
import { ErrorBox } from './ErrorBox';

export interface FeedPage {
  items: ActivityItem[];
  nextBefore?: string;
}

const TYPE_LABEL: Record<ActivityType, string> = {
  'transfer.created': 'Переказ створено',
  'transfer.completed': 'Переказ виконано',
  'transfer.failed': 'Переказ не вдався',
  'transfer.received': 'Отримано переказ',
  'split.requested': 'Запит на спільний рахунок',
  'split.paid': 'Частку сплачено',
  'split.settled': 'Спільний рахунок закрито',
  'split.overdue': 'Частку прострочено',
};
const PAGE = 20;

/** Payload fields are shown as TEXT only (React escapes them); never as HTML. */
export function describe(item: ActivityItem): string {
  const p = item.payload;
  const amount = typeof p.amount === 'string' ? p.amount : null;
  const currency = typeof p.currency === 'string' ? p.currency : '';
  const reason = typeof p.reason === 'string' ? p.reason : null;
  return [amount ? `${amount} ${currency}`.trim() : null, reason].filter(Boolean).join(' · ');
}

function parsePage(raw: unknown): FeedPage {
  const o = (raw ?? {}) as { items?: unknown[]; nextBefore?: unknown };
  const items = (Array.isArray(o.items) ? o.items : [])
    .map(parseActivityItem)
    .filter((i): i is ActivityItem => i !== null);
  return { items, nextBefore: typeof o.nextBefore === 'string' ? o.nextBefore : undefined };
}

export function ActivityFeed({ initial }: { initial: FeedPage }) {
  const bff = useBff();
  const rt = useRealtime();
  const [type, setType] = useState<ActivityType | null>(null);
  const [items, setItems] = useState<ActivityItem[]>(initial.items);
  const [nextBefore, setNextBefore] = useState<string | undefined>(initial.nextBefore);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { noteActivity, epoch, liveActivity } = rt;

  useEffect(() => noteActivity(initial.items), [initial.items, noteActivity]);

  const load = useCallback(
    async (opts: { type: ActivityType | null; before?: string }) => {
      const qs = new URLSearchParams({ limit: String(PAGE) });
      if (opts.type) qs.set('type', opts.type);
      if (opts.before) qs.set('before', opts.before);
      return parsePage(await bff.request(`/activity?${qs}`));
    },
    [bff],
  );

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

  const choose = (t: ActivityType | null) =>
    run(async () => {
      setType(t);
      const page = await load({ type: t });
      setItems(page.items);
      setNextBefore(page.nextBefore);
      noteActivity(page.items);
    });

  const more = () =>
    run(async () => {
      if (!nextBefore) return;
      const page = await load({ type, before: nextBefore });
      setItems((cur) => mergeActivity(cur, page.items));
      setNextBefore(page.nextBefore);
    });

  // After a reconnect: refetch the first page so nothing missed stays missing.
  useEffect(() => {
    if (epoch === 0) return;
    let cancelled = false;
    load({ type })
      .then((page) => {
        if (cancelled) return;
        setItems((cur) => mergeActivity(cur, page.items));
        noteActivity(page.items);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [epoch]); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = useMemo(
    () => mergeActivity(items, type ? liveActivity.filter((i) => i.type === type) : liveActivity),
    [items, liveActivity, type],
  );

  return (
    <section aria-label="Стрічка активності">
      <div role="group" aria-label="Фільтр за типом" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button type="button" aria-pressed={type === null} onClick={() => choose(null)}>
          Усі
        </button>
        {ACTIVITY_TYPES.map((t) => (
          <button key={t} type="button" aria-pressed={type === t} onClick={() => choose(t)}>
            {TYPE_LABEL[t]}
          </button>
        ))}
      </div>
      {error && <ErrorBox message={error} />}
      {shown.length === 0 && !loading && <p>Подій поки немає.</p>}
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {shown.map((it) => (
          <li key={it.id} style={{ borderBottom: '1px solid #eaeef2', padding: '8px 0' }}>
            <strong>{TYPE_LABEL[it.type]}</strong> {describe(it)}
            {it.billId && (
              <>
                {' '}
                <a href={`/split/${it.billId}`}>Відкрити рахунок</a>
              </>
            )}
            <div style={{ color: '#57606a', fontSize: 12 }}>
              <LocalTime iso={it.occurredAt} />
            </div>
          </li>
        ))}
      </ul>
      {nextBefore && (
        <button type="button" onClick={more} disabled={loading}>
          {loading ? 'Завантаження…' : 'Показати ще'}
        </button>
      )}
    </section>
  );
}

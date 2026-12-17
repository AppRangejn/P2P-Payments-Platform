import { Suspense } from 'react';
import { ActivityFeed, type FeedPage } from '@/components/ActivityFeed';
import { ErrorBox, Skeleton } from '@/components/ErrorBox';
import { bffGet, load } from '@/lib/bff-server';
import { parseActivityItem, type ActivityItem } from '@/lib/realtime/messages';

async function FirstPage() {
  const res = await load(() => bffGet<{ items?: unknown[]; nextBefore?: string }>('/activity?limit=20', '/activity'));
  if (res.error !== null) return <ErrorBox message={res.error} />;
  const page: FeedPage = {
    items: (res.data.items ?? []).map(parseActivityItem).filter((i): i is ActivityItem => i !== null),
    nextBefore: res.data.nextBefore,
  };
  return <ActivityFeed initial={page} />;
}

export default function ActivityPage() {
  return (
    <main>
      <h1>Активність</h1>
      <Suspense fallback={<Skeleton lines={5} />}>
        <FirstPage />
      </Suspense>
    </main>
  );
}

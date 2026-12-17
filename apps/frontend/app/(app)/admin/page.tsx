import { Suspense } from 'react';
import { EventLog } from '@/components/admin/EventLog';
import { ReconciliationCard, SagaTimingsTable, TracesTable } from '@/components/admin/Sections';
import { ErrorBox, Skeleton } from '@/components/ErrorBox';
import { bffGet, load } from '@/lib/bff-server';

// The role check here only decides what to render; every /admin/* call below
// is enforced again by the BFF (AdminGuard) and by the ledger.
export default async function AdminPage() {
  const session = await load(() => bffGet<{ role: string }>('/auth/session', '/admin'));
  if (session.error !== null) return <main><ErrorBox message={session.error} /></main>;
  if (session.data.role !== 'admin') {
    return (
      <main>
        <h1>403</h1>
        <p>Ця сторінка лише для адміністраторів.</p>
      </main>
    );
  }
  return (
    <main style={{ maxWidth: 1000 }}>
      <h1>Адмін-панель</h1>
      <h2>Звірка книг</h2>
      <Suspense fallback={<Skeleton lines={4} />}>
        <ReconciliationCard />
      </Suspense>
      <h2>Останні трейси</h2>
      <Suspense fallback={<Skeleton lines={4} />}>
        <TracesTable />
      </Suspense>
      <h2>Час кроків саги</h2>
      <Suspense fallback={<Skeleton lines={4} />}>
        <SagaTimingsTable />
      </Suspense>
      <EventLog />
    </main>
  );
}

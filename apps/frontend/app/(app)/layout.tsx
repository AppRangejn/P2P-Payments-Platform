import { headers } from 'next/headers';
import { AppHeader } from '@/components/AppHeader';
import { ErrorBox } from '@/components/ErrorBox';
import { bffGet, load } from '@/lib/bff-server';
import { RealtimeProvider } from '@/lib/realtime/RealtimeProvider';

/** Authenticated area: one realtime connection for every page below. */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const here = headers().get('x-pathname') ?? '/wallets';
  const session = await load(() => bffGet<{ userId: string; role: string }>('/auth/session', here));
  if (session.error !== null) {
    return (
      <main>
        <ErrorBox message={session.error} />
      </main>
    );
  }
  return (
    <RealtimeProvider>
      <AppHeader role={session.data.role} />
      {children}
    </RealtimeProvider>
  );
}

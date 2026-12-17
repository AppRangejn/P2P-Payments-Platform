import { notFound } from 'next/navigation';
import { ErrorBox } from '@/components/ErrorBox';
import { SplitBillDetail } from '@/components/split/SplitBillDetail';
import { bffGet, load } from '@/lib/bff-server';
import type { WalletView } from '@/lib/realtime/stores';
import { UUID_RE, type BillView } from '@/lib/split';

export default async function SplitBillPage({
  params,
}: {
  params: { id: string };
}) {
  // The id goes into a BFF path: only a UUID is allowed to reach it.
  if (!UUID_RE.test(params.id)) notFound();
  const path = `/split/${params.id}`;
  const [bill, wallets] = await Promise.all([
    load(() => bffGet<BillView>(`/split-bills/${params.id}`, path)),
    load(() => bffGet<WalletView[]>('/wallets', path)),
  ]);
  if (bill.error !== null) {
    return (
      <main>
        <h1>Спільний рахунок</h1>
        <ErrorBox message={bill.error} />
      </main>
    );
  }
  return (
    <main>
      <h1>Спільний рахунок</h1>
      <SplitBillDetail initial={bill.data} wallets={wallets.data ?? []} />
    </main>
  );
}

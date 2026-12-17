import { ErrorBox } from '@/components/ErrorBox';
import { SplitBillList } from '@/components/split/SplitBillList';
import { bffGet, load } from '@/lib/bff-server';
import type { BillPage } from '@/lib/split';

export default async function SplitPage() {
  const bills = await load(() =>
    bffGet<BillPage>('/split-bills?limit=20', '/split'),
  );
  return (
    <main>
      <h1>Спільні рахунки</h1>
      <p>
        <a href="/split/new">Створити рахунок</a>
      </p>
      {bills.error !== null ? (
        <ErrorBox message={bills.error} />
      ) : (
        <SplitBillList initial={bills.data} />
      )}
    </main>
  );
}

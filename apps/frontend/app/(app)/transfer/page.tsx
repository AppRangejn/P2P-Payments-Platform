import { ErrorBox } from '@/components/ErrorBox';
import { TransferForm } from '@/components/TransferForm';
import { bffGet, load } from '@/lib/bff-server';
import type { WalletView } from '@/lib/realtime/stores';

export default async function TransferPage() {
  const wallets = await load(() => bffGet<WalletView[]>('/wallets', '/transfer'));
  return (
    <main>
      <h1>Переказ</h1>
      {wallets.error !== null ? (
        <ErrorBox message={wallets.error} />
      ) : wallets.data.length === 0 ? (
        <p>
          Спершу створіть гаманець і поповніть його на сторінці <a href="/wallets">Гаманці</a>.
        </p>
      ) : (
        <TransferForm initialWallets={wallets.data} />
      )}
    </main>
  );
}

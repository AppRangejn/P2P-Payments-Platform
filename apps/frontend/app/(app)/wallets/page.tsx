import { ErrorBox } from '@/components/ErrorBox';
import { WalletList } from '@/components/WalletList';
import { bffGet, load } from '@/lib/bff-server';
import type { WalletView } from '@/lib/realtime/stores';

// Server Component: the first paint carries the wallets (no spinner); the
// client component then keeps balances live from WebSocket pushes.
export default async function WalletsPage() {
  const wallets = await load(() => bffGet<WalletView[]>('/wallets', '/wallets'));
  return (
    <main>
      <h1>Мої гаманці</h1>
      {wallets.error !== null ? (
        <ErrorBox message={wallets.error} />
      ) : (
        <WalletList initial={wallets.data} />
      )}
    </main>
  );
}

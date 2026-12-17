'use client';

import { useEffect, useRef, useState } from 'react';
import { BffError } from '@/lib/bff-client';
import { useBff } from '@/lib/bff-context';
import { IdempotentAttempt, isUnknownOutcome } from '@/lib/idempotency';
import { CURRENCIES, validateAmount } from '@/lib/money';
import { useRealtime } from '@/lib/realtime/RealtimeProvider';
import type { WalletView } from '@/lib/realtime/stores';
import { ErrorBox } from './ErrorBox';

/**
 * Wallets: first render comes from the Server Component (`initial`), then the
 * list is owned by the realtime store so `balance.changed` pushes update it.
 * Deposit is the mock bank rail of the ledger (spec §9); the key lifecycle is
 * the same as for transfers.
 */
export function WalletList({ initial }: { initial: WalletView[] }) {
  const bff = useBff();
  const rt = useRealtime();
  useEffect(() => rt.seedWallets(initial), [initial, rt.seedWallets]); // eslint-disable-line react-hooks/exhaustive-deps
  const wallets = rt.wallets ?? initial;

  const [currency, setCurrency] = useState<string>('USD');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function reload() {
    rt.replaceWallets(await bff.request<WalletView[]>('/wallets'));
  }

  async function createWallet() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // Get-or-create on the ledger: naturally idempotent, no key needed.
      await bff.request('/wallets', { method: 'POST', body: { currency } });
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Гаманці">
      {error && <ErrorBox message={error} />}
      {wallets.length === 0 && <p>Гаманців поки немає. Створіть перший нижче.</p>}
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {wallets.map((w) => (
          <WalletRow key={w.id} wallet={w} onChanged={reload} />
        ))}
      </ul>
      <div>
        <label>
          Валюта{' '}
          <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
            {CURRENCIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>{' '}
        <button type="button" onClick={createWallet} disabled={busy}>
          Створити гаманець
        </button>
      </div>
    </section>
  );
}

function WalletRow({ wallet, onChanged }: { wallet: WalletView; onChanged: () => Promise<void> }) {
  const bff = useBff();
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = useRef(new IdempotentAttempt());

  async function deposit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const invalid = validateAmount(amount, wallet.currency);
    if (invalid) return setError(invalid);
    setBusy(true);
    setError(null);
    const key = attempt.current.begin(amount.trim());
    try {
      await bff.request(`/wallets/${wallet.id}/deposit`, {
        method: 'POST',
        body: { amount: amount.trim() },
        headers: { 'Idempotency-Key': key },
      });
      attempt.current.settle();
      setAmount('');
      await onChanged();
    } catch (err) {
      const status = err instanceof BffError ? err.status : null;
      if (!isUnknownOutcome(status)) attempt.current.settle();
      setError(
        isUnknownOutcome(status)
          ? `${(err as Error).message}. Результат невідомий — натисніть ще раз, повтор безпечний.`
          : (err as Error).message,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <li style={{ border: '1px solid #d0d7de', borderRadius: 8, padding: 12, margin: '8px 0' }}>
      <strong>{wallet.currency}</strong>: {wallet.balance}
      <span style={{ color: '#57606a' }}>
        {' '}
        (доступно {wallet.available}, зарезервовано {wallet.held})
      </span>
      <form onSubmit={deposit} style={{ marginTop: 8 }}>
        <input
          aria-label={`Сума поповнення ${wallet.currency}`}
          inputMode="decimal"
          placeholder="10.00"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />{' '}
        <button type="submit" disabled={busy}>
          Поповнити
        </button>
        {error && <ErrorBox message={error} />}
      </form>
    </li>
  );
}

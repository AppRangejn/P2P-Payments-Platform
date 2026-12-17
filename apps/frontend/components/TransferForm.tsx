'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { BffError } from '@/lib/bff-client';
import { useBff } from '@/lib/bff-context';
import { IdempotentAttempt, isUnknownOutcome } from '@/lib/idempotency';
import { CURRENCIES, validateAmount } from '@/lib/money';
import { useRealtime } from '@/lib/realtime/RealtimeProvider';
import type { WalletView } from '@/lib/realtime/stores';
import { ErrorBox } from './ErrorBox';
import { TransferProgress } from './TransferProgress';

interface TransferView {
  id: string;
  state: string;
  failureReason?: string | null;
}

const TERMINAL = new Set(['COMPLETED', 'FAILED']);

/**
 * Transfer form. It is a Client Component calling the BFF with an explicit
 * Idempotency-Key (spec §4.2), NOT a Server Action: the key has to outlive a
 * failed attempt so a retry cannot create a second transfer (invariant 5).
 */
export function TransferForm({ initialWallets }: { initialWallets: WalletView[] }) {
  const bff = useBff();
  const rt = useRealtime();
  useEffect(() => rt.seedWallets(initialWallets), [initialWallets]); // eslint-disable-line react-hooks/exhaustive-deps
  const wallets = rt.wallets ?? initialWallets;

  const [fromId, setFromId] = useState(initialWallets[0]?.id ?? '');
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  const [toCurrency, setToCurrency] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [unknown, setUnknown] = useState(false);
  const [pending, setPending] = useState(false);
  const [transfer, setTransfer] = useState<TransferView | null>(null);
  const attempt = useRef(new IdempotentAttempt());
  const inFlight = useRef(false); // synchronous guard: state updates are async, a double click is not

  const from = wallets.find((w) => w.id === fromId);
  const pushed = transfer ? rt.transferStatuses[transfer.id] : undefined;
  const state = pushed?.state ?? transfer?.state ?? null;
  const terminal = state !== null && TERMINAL.has(state);
  const reason = pushed?.reason ?? transfer?.failureReason ?? null;

  // Fallback while the socket is not online (and catch-up after a reconnect):
  // poll the transfer with growing delays until it is terminal.
  const online = rt.connection.status === 'online';
  useEffect(() => {
    if (!transfer || terminal) return;
    let stopped = false;
    let delay = online ? 5000 : 1500;
    let timer: number;
    const tick = async () => {
      try {
        const t = await bff.request<TransferView>(`/transfers/${transfer.id}`);
        if (!stopped) setTransfer((cur) => (cur && cur.id === t.id ? { ...cur, ...t } : cur));
      } catch {
        // transient: next tick tries again
      }
      delay = Math.min(delay * 1.5, 15000);
      if (!stopped) timer = window.setTimeout(tick, delay);
    };
    timer = window.setTimeout(tick, delay);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [transfer?.id, terminal, online, rt.epoch, bff]); // eslint-disable-line react-hooks/exhaustive-deps

  const fingerprint = useMemo(
    () => JSON.stringify([fromId, to.trim(), amount.trim(), from?.currency, toCurrency]),
    [fromId, to, amount, from?.currency, toCurrency],
  );

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (inFlight.current || !from) return;
    const invalid =
      validateAmount(amount, from.currency) ??
      (/^\S+@\S+\.\S+$/.test(to.trim()) ? null : 'Вкажіть email отримувача');
    if (invalid) return setError(invalid);

    inFlight.current = true;
    setPending(true);
    setError(null);
    setUnknown(false);
    // Same body => same key (retry after an unknown outcome); changed body => new key.
    const key = attempt.current.begin(fingerprint);
    try {
      const created = await bff.request<TransferView>('/transfers', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: {
          fromWalletId: from.id,
          toWalletIdentifier: to.trim(),
          amount: amount.trim(),
          currency: from.currency,
          ...(toCurrency ? { toCurrency } : {}),
        },
      });
      attempt.current.settle(); // definite outcome: the next submit is a new transfer
      setTransfer(created);
      setAmount('');
    } catch (err) {
      const status = err instanceof BffError ? err.status : null;
      if (isUnknownOutcome(status)) {
        // The server may have created it: keep the key, ask the user to retry.
        setUnknown(true);
      } else {
        attempt.current.settle();
      }
      setError((err as Error).message);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} aria-label="Переказ">
      <p>
        <label>
          З гаманця{' '}
          <select value={fromId} onChange={(e) => setFromId(e.target.value)}>
            {wallets.map((w) => (
              <option key={w.id} value={w.id}>
                {w.currency} — доступно {w.available}
              </option>
            ))}
          </select>
        </label>
      </p>
      <p>
        <label>
          Email отримувача{' '}
          <input type="email" value={to} onChange={(e) => setTo(e.target.value)} required />
        </label>
      </p>
      <p>
        <label>
          Сума{' '}
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required />
        </label>{' '}
        {from?.currency}
      </p>
      <p>
        <label>
          Валюта отримувача (необовʼязково, конвертація){' '}
          <select value={toCurrency} onChange={(e) => setToCurrency(e.target.value)}>
            <option value="">та сама</option>
            {CURRENCIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
      </p>
      {error && (
        <ErrorBox message={error}>
          {unknown && (
            <p>Результат невідомий: переказ міг бути створений. Повтор використає той самий ключ і не створить дубль.</p>
          )}
        </ErrorBox>
      )}
      <button type="submit" disabled={pending || !from}>
        {unknown ? 'Повторити (безпечно)' : pending ? 'Надсилання…' : 'Надіслати'}
      </button>
      {transfer && state && (
        <section aria-label="Статус переказу">
          <h3>Переказ {transfer.id.slice(0, 8)}</h3>
          <TransferProgress state={state} reason={reason} />
        </section>
      )}
    </form>
  );
}

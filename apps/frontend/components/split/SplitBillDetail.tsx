'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BffError } from '@/lib/bff-client';
import { useBff } from '@/lib/bff-context';
import { IdempotentAttempt, isUnknownOutcome } from '@/lib/idempotency';
import { useRealtime } from '@/lib/realtime/RealtimeProvider';
import type { WalletView } from '@/lib/realtime/stores';
import {
  billStatusLabel,
  isOverdue,
  shareStatusLabel,
  type BillView,
  type ShareView,
} from '@/lib/split';
import {
  useTransferProgress,
  type TransferView,
} from '@/lib/useTransferProgress';
import { ErrorBox } from '../ErrorBox';
import { LocalTime } from '../LocalTime';
import { TransferProgress } from '../TransferProgress';

/**
 * One bill. The server decides what I may see (a participant gets only their
 * own share); this component renders exactly what it receives.
 */
export function SplitBillDetail({
  initial,
  wallets,
}: {
  initial: BillView;
  wallets: WalletView[];
}) {
  const bff = useBff();
  const rt = useRealtime();
  const [bill, setBill] = useState(initial);

  const refetch = useCallback(async () => {
    try {
      setBill(await bff.request<BillView>(`/split-bills/${initial.id}`));
    } catch {
      // keep the last known state; the next trigger retries
    }
  }, [bff, initial.id]);

  // Catch up after a reconnect (settlement may have happened while offline).
  useEffect(() => {
    if (rt.epoch > 0) void refetch();
  }, [rt.epoch]); // eslint-disable-line react-hooks/exhaustive-deps

  // The initiator does not own the participants' transfers (GET /transfers/:id
  // is 404 for them) and gets no transfer.status pushes, so they follow the
  // BILL instead: a split.paid / split.settled event for it means "reload".
  const seenEvents = useRef(new Set<string>());
  useEffect(() => {
    if (bill.role !== 'initiator') return;
    const fresh = rt.liveActivity.filter(
      (a) =>
        a.billId === initial.id &&
        (a.type === 'split.paid' || a.type === 'split.settled') &&
        !seenEvents.current.has(a.id),
    );
    if (fresh.length === 0) return;
    fresh.forEach((a) => seenEvents.current.add(a.id));
    void refetch();
  }, [rt.liveActivity]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <section aria-label="Спільний рахунок">
      <h2>{bill.title ?? `Рахунок ${bill.id.slice(0, 8)}`}</h2>
      <p>
        {bill.total} {bill.currency} · {billStatusLabel(bill.status)} · сплачено{' '}
        {bill.paid} ({bill.paidCount}/{bill.participantCount})
      </p>
      <p>
        {bill.role === 'initiator'
          ? 'Ви створили цей рахунок.'
          : `Виставив(ла): ${bill.initiatorEmail}`}
        {bill.dueAt && (
          <>
            {' '}
            Сплатити до <LocalTime iso={bill.dueAt} />.
          </>
        )}
      </p>
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {bill.shares.map((s) => (
          <ShareRow
            key={s.id}
            bill={bill}
            share={s}
            wallets={wallets}
            onPaid={refetch}
          />
        ))}
      </ul>
    </section>
  );
}

function ShareRow({
  bill,
  share,
  wallets,
  onPaid,
}: {
  bill: BillView;
  share: ShareView;
  wallets: WalletView[];
  onPaid: () => Promise<void>;
}) {
  const bff = useBff();
  const candidates = wallets.filter((w) => w.currency === bill.currency);
  const [walletId, setWalletId] = useState(candidates[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const [unknown, setUnknown] = useState(false);
  const [pending, setPending] = useState(false);
  const attempt = useRef(new IdempotentAttempt());
  const inFlight = useRef(false);
  // A share can already have a live transfer (started earlier or in another
  // tab). Only its payer owns that transfer: for the initiator the id belongs
  // to someone else (404 on every poll), so it is never followed.
  const { transfer, setTransfer, state, terminal, reason } =
    useTransferProgress(
      bill.role === 'participant' &&
        share.transferId &&
        share.status === 'UNPAID'
        ? { id: share.transferId, state: 'CREATED' }
        : null,
    );
  const fingerprint = useMemo(
    () => JSON.stringify([share.id, walletId]),
    [share.id, walletId],
  );

  // Settlement happens in the saga's COMPLETED transaction: refresh when it lands.
  useEffect(() => {
    if (state === 'COMPLETED' || state === 'FAILED') void onPaid();
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps

  // Only the participant's own share is ever unpaid-and-payable here: the
  // initiator is never a participant, so they never get a pay button.
  const payable =
    bill.role === 'participant' &&
    share.status === 'UNPAID' &&
    (!transfer || state === 'FAILED');

  async function pay() {
    if (inFlight.current || !walletId) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    setUnknown(false);
    const key = attempt.current.begin(fingerprint);
    try {
      const created = await bff.request<TransferView>(
        `/split-bills/${bill.id}/shares/${share.id}/pay`,
        {
          method: 'POST',
          headers: { 'Idempotency-Key': key },
          body: { fromWalletId: walletId },
        },
      );
      attempt.current.settle();
      setTransfer(created);
    } catch (err) {
      const status = err instanceof BffError ? err.status : null;
      if (isUnknownOutcome(status)) setUnknown(true);
      else attempt.current.settle();
      setError((err as Error).message);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  const overdue = isOverdue(share, bill.dueAt);
  return (
    <li style={{ borderBottom: '1px solid #eaeef2', padding: '8px 0' }}>
      <strong>{share.participantEmail}</strong>: {share.amount} {share.currency}{' '}
      · {shareStatusLabel(share.status)}
      {overdue && <span style={{ color: '#cf222e' }}> · прострочено</span>}
      {transfer && state && !(share.status === 'PAID') && (
        <TransferProgress state={state} reason={reason} />
      )}
      {payable && (
        <div>
          {candidates.length === 0 ? (
            <p>
              Немає гаманця у {bill.currency}: створіть його на сторінці{' '}
              <a href="/wallets">Гаманці</a>.
            </p>
          ) : (
            <>
              <label>
                З гаманця{' '}
                <select
                  value={walletId}
                  onChange={(e) => setWalletId(e.target.value)}
                >
                  {candidates.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.currency} — доступно {w.available}
                    </option>
                  ))}
                </select>
              </label>{' '}
              <button
                type="button"
                onClick={pay}
                disabled={pending || (!!transfer && !terminal)}
              >
                {unknown
                  ? 'Повторити (безпечно)'
                  : pending
                    ? 'Надсилання…'
                    : 'Сплатити свою частку'}
              </button>
            </>
          )}
        </div>
      )}
      {error && (
        <ErrorBox message={error}>
          {unknown && (
            <p>
              Результат невідомий: платіж міг пройти. Повтор використає той
              самий ключ і не створить дубль.
            </p>
          )}
        </ErrorBox>
      )}
    </li>
  );
}

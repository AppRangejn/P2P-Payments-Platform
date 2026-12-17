'use client';

import { useMemo, useRef, useState } from 'react';
import { BffError } from '@/lib/bff-client';
import { useBff } from '@/lib/bff-context';
import { IdempotentAttempt, isUnknownOutcome } from '@/lib/idempotency';
import { CURRENCIES } from '@/lib/money';
import {
  MAX_PARTICIPANTS,
  UUID_RE,
  buildBillBody,
  customTotal,
  type BillDraft,
  type ParticipantInput,
} from '@/lib/split';
import { ErrorBox } from '../ErrorBox';

/**
 * Create a bill. Same key lifecycle as the transfer form (invariant 5): the key
 * survives an unknown outcome, a changed draft gets a new key.
 */
export function SplitBillForm() {
  const bff = useBff();
  const [currency, setCurrency] = useState<string>('USD');
  const [title, setTitle] = useState('');
  const [dueAt, setDueAt] = useState('');
  const [mode, setMode] = useState<'equal' | 'custom'>('equal');
  const [total, setTotal] = useState('');
  const [rows, setRows] = useState<ParticipantInput[]>([
    { email: '', amount: '' },
  ]);
  const [error, setError] = useState<string | null>(null);
  const [unknown, setUnknown] = useState(false);
  const [pending, setPending] = useState(false);
  const attempt = useRef(new IdempotentAttempt());
  const inFlight = useRef(false);

  const draft: BillDraft = {
    currency,
    title,
    dueAt,
    mode,
    total,
    participants: rows,
  };
  const fingerprint = useMemo(
    () =>
      JSON.stringify([
        currency,
        title.trim(),
        dueAt,
        mode,
        mode === 'equal' ? total.trim() : null,
        rows,
      ]),
    [currency, title, dueAt, mode, total, rows],
  );
  const sum = mode === 'custom' ? customTotal(rows, currency) : null;

  const setRow = (i: number, patch: Partial<ParticipantInput>) =>
    setRows((cur) => cur.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (inFlight.current) return;
    const built = buildBillBody(draft);
    if ('error' in built) return setError(built.error);

    inFlight.current = true;
    setPending(true);
    setError(null);
    setUnknown(false);
    const key = attempt.current.begin(fingerprint);
    try {
      const created = await bff.request<{ id: string }>('/split-bills', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: built.body,
      });
      attempt.current.settle();
      // The id goes into a navigation path: only a UUID is followed.
      if (!UUID_RE.test(created.id))
        throw new Error('Некоректна відповідь сервера');
      window.location.assign(`/split/${created.id}`);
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

  return (
    <form onSubmit={submit} aria-label="Новий спільний рахунок">
      <p>
        <label>
          Назва{' '}
          <input
            value={title}
            maxLength={80}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
      </p>
      <p>
        <label>
          Валюта{' '}
          <select
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
          >
            {CURRENCIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
      </p>
      <p>
        <label>
          Сплатити до (необовʼязково){' '}
          <input
            type="datetime-local"
            value={dueAt}
            onChange={(e) => setDueAt(e.target.value)}
          />
        </label>
      </p>
      <fieldset>
        <legend>Розподіл</legend>
        <label>
          <input
            type="radio"
            checked={mode === 'equal'}
            onChange={() => setMode('equal')}
          />{' '}
          Порівну
        </label>{' '}
        <label>
          <input
            type="radio"
            checked={mode === 'custom'}
            onChange={() => setMode('custom')}
          />{' '}
          Різні суми
        </label>
        {mode === 'equal' && (
          <p>
            <label>
              Загальна сума{' '}
              <input
                inputMode="decimal"
                value={total}
                onChange={(e) => setTotal(e.target.value)}
              />
            </label>{' '}
            {currency}
          </p>
        )}
      </fieldset>
      <fieldset>
        <legend>Учасники</legend>
        {rows.map((r, i) => (
          <p key={i}>
            <input
              type="email"
              aria-label={`Email учасника ${i + 1}`}
              value={r.email}
              onChange={(e) => setRow(i, { email: e.target.value })}
            />{' '}
            {mode === 'custom' && (
              <input
                inputMode="decimal"
                aria-label={`Сума учасника ${i + 1}`}
                value={r.amount}
                onChange={(e) => setRow(i, { amount: e.target.value })}
              />
            )}{' '}
            {rows.length > 1 && (
              <button
                type="button"
                onClick={() => setRows((cur) => cur.filter((_, j) => j !== i))}
              >
                Прибрати
              </button>
            )}
          </p>
        ))}
        {rows.length < MAX_PARTICIPANTS && (
          <button
            type="button"
            onClick={() =>
              setRows((cur) => [...cur, { email: '', amount: '' }])
            }
          >
            Додати учасника
          </button>
        )}
        {sum !== null && (
          <p>
            Разом: {sum} {currency}
          </p>
        )}
      </fieldset>
      {error && (
        <ErrorBox message={error}>
          {unknown && (
            <p>
              Результат невідомий: рахунок міг бути створений. Повтор використає
              той самий ключ і не створить дубль.
            </p>
          )}
        </ErrorBox>
      )}
      <button type="submit" disabled={pending}>
        {unknown
          ? 'Повторити (безпечно)'
          : pending
            ? 'Створення…'
            : 'Створити рахунок'}
      </button>
    </form>
  );
}

/** Saga states in happy-path order (payments-service TransferState). */
export const HAPPY_PATH = [
  'CREATED',
  'RISK_CHECKED',
  'RESOLVED',
  'HOLDING',
  'HELD',
  'CAPTURING',
  'COMPLETED',
] as const;

const LABEL: Record<string, string> = {
  CREATED: 'Створено',
  RISK_CHECKED: 'Перевірка ризику',
  RESOLVED: 'Отримувача знайдено',
  HOLDING: 'Резервування коштів',
  HELD: 'Кошти зарезервовано',
  CAPTURING: 'Списання',
  COMPENSATING: 'Скасування (повернення коштів)',
  COMPLETED: 'Виконано',
  FAILED: 'Не вдалося',
};

export function TransferProgress({
  state,
  reason,
}: {
  state: string;
  reason?: string | null;
}) {
  const failed = state === 'FAILED' || state === 'COMPENSATING';
  const idx = HAPPY_PATH.indexOf(state as (typeof HAPPY_PATH)[number]);
  return (
    <div aria-live="polite" data-state={state}>
      <ol style={{ listStyle: 'none', padding: 0, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {HAPPY_PATH.map((s, i) => {
          const done = !failed && idx >= i;
          return (
            <li
              key={s}
              data-done={done}
              style={{
                padding: '2px 8px',
                borderRadius: 12,
                fontSize: 13,
                background: done ? '#dafbe1' : '#eaeef2',
                color: done ? '#1a7f37' : '#57606a',
              }}
            >
              {LABEL[s]}
            </li>
          );
        })}
      </ol>
      <p>
        <strong>{LABEL[state] ?? state}</strong>
        {failed && reason ? ` — ${reason}` : ''}
      </p>
    </div>
  );
}

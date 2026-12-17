import { ErrorBox } from '../ErrorBox';
import { LocalTime } from '../LocalTime';
import { bffGet, load } from '@/lib/bff-server';

interface Recon {
  consistent: boolean;
  checkedAt: string;
  zeroSum: {
    ok: boolean;
    currencies: { currency: string; creditsMinor: string; debitsMinor: string; netMinor: string; postings: number }[];
    unbalancedEntries: { entryId: string; currency: string; netMinor: string }[];
  };
  rebuild: { ok: boolean; accountsChecked: number; eventsReplayed: number; mismatches: string[]; truncated: boolean };
}
interface TraceSummary {
  traceId: string;
  rootOperation: string;
  rootService: string;
  startTime: string;
  durationMs: number;
  spanCount: number;
  services: string[];
  hasError: boolean;
}
interface StepTiming {
  step: string;
  count: number;
  errorCount: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

const JAEGER_UI = process.env.JAEGER_UI_URL ?? '';

/** Streamed section: the reconciliation replays the whole log, so it is slow. */
export async function ReconciliationCard() {
  const res = await load(() => bffGet<Recon>('/admin/reconciliation', '/admin'));
  if (res.error !== null) return <ErrorBox message={res.error} />;
  const r = res.data;
  return (
    <div>
      <p role="status" style={{ color: r.consistent ? '#1a7f37' : '#cf222e' }}>
        <strong>{r.consistent ? 'Книги збігаються' : 'Є розбіжності!'}</strong>{' '}
        <span style={{ color: '#57606a' }}>перевірено <LocalTime iso={r.checkedAt} /></span>
      </p>
      <p>
        Подвійний запис: {r.zeroSum.ok ? 'сума = 0' : 'порушено'} · перерахунок з подій: {r.rebuild.ok ? 'ок' : 'розбіжності'} (рахунків{' '}
        {r.rebuild.accountsChecked}, подій {r.rebuild.eventsReplayed})
      </p>
      <table>
        <thead>
          <tr>
            <th>Валюта</th>
            <th>Кредити (мін.)</th>
            <th>Дебети (мін.)</th>
            <th>Net</th>
            <th>Проводок</th>
          </tr>
        </thead>
        <tbody>
          {r.zeroSum.currencies.map((c) => (
            <tr key={c.currency}>
              <td>{c.currency}</td>
              <td>{c.creditsMinor}</td>
              <td>{c.debitsMinor}</td>
              <td>{c.netMinor}</td>
              <td>{c.postings}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {r.zeroSum.unbalancedEntries.length > 0 && (
        <ErrorBox message={`Незбалансованих записів: ${r.zeroSum.unbalancedEntries.length}`} />
      )}
      {r.rebuild.mismatches.length > 0 && (
        <ul>
          {r.rebuild.mismatches.map((m, i) => (
            <li key={i}>{m}</li>
          ))}
          {r.rebuild.truncated && <li>…список обрізано</li>}
        </ul>
      )}
    </div>
  );
}

export async function TracesTable() {
  const res = await load(() => bffGet<{ traces: TraceSummary[] }>('/admin/traces?limit=10', '/admin'));
  if (res.error !== null) return <ErrorBox message={res.error} />;
  if (res.data.traces.length === 0) return <p>Трейсів поки немає.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>Операція</th>
          <th>Сервіси</th>
          <th>мс</th>
          <th>Спанів</th>
          <th>Час</th>
          <th>Trace</th>
        </tr>
      </thead>
      <tbody>
        {res.data.traces.map((t) => (
          <tr key={t.traceId} style={t.hasError ? { color: '#cf222e' } : undefined}>
            <td>{t.rootOperation}{t.hasError ? ' (помилка)' : ''}</td>
            <td>{t.services.join(', ')}</td>
            <td>{t.durationMs}</td>
            <td>{t.spanCount}</td>
            <td><LocalTime iso={t.startTime} timeOnly /></td>
            <td>
              {JAEGER_UI ? (
                <a href={`${JAEGER_UI}/trace/${encodeURIComponent(t.traceId)}`} target="_blank" rel="noreferrer noopener">
                  {t.traceId.slice(0, 8)}
                </a>
              ) : (
                <code>{t.traceId.slice(0, 8)}</code>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export async function SagaTimingsTable() {
  const res = await load(() =>
    bffGet<{ sampledTraces: number; steps: StepTiming[] }>('/admin/saga-timings', '/admin'),
  );
  if (res.error !== null) return <ErrorBox message={res.error} />;
  if (res.data.steps.length === 0) return <p>Даних про кроки саги поки немає.</p>;
  return (
    <>
      <p style={{ color: '#57606a' }}>Вибірка: {res.data.sampledTraces} трейсів (Jaeger in-memory)</p>
      <table>
        <thead>
          <tr>
            <th>Крок</th>
            <th>К-сть</th>
            <th>Помилок</th>
            <th>avg мс</th>
            <th>p50</th>
            <th>p95</th>
            <th>max</th>
          </tr>
        </thead>
        <tbody>
          {res.data.steps.map((s) => (
            <tr key={s.step}>
              <td>{s.step}</td>
              <td>{s.count}</td>
              <td>{s.errorCount}</td>
              <td>{s.avgMs}</td>
              <td>{s.p50Ms}</td>
              <td>{s.p95Ms}</td>
              <td>{s.maxMs}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

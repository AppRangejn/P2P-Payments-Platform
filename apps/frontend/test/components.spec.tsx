import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityFeed } from '@/components/ActivityFeed';
import { ConnectionBadgeView } from '@/components/ConnectionBadge';
import { TransferForm } from '@/components/TransferForm';
import { BffError } from '@/lib/bff-client';
import type { ConnectionState } from '@/lib/realtime/client';
import type { WalletView } from '@/lib/realtime/stores';

const request = vi.fn();
const rt = {
  connection: { status: 'online' } as ConnectionState,
  retryNow: vi.fn(),
  epoch: 0,
  wallets: null as WalletView[] | null,
  seedWallets: vi.fn(),
  replaceWallets: vi.fn(),
  transferStatuses: {} as Record<string, unknown>,
  liveActivity: [] as unknown[],
  noteActivity: vi.fn(),
};
vi.mock('@/lib/bff-context', () => ({ useBff: () => ({ request, refreshOnce: vi.fn() }) }));
vi.mock('@/lib/realtime/RealtimeProvider', () => ({ useRealtime: () => rt }));

const wallet: WalletView = { id: 'w1', currency: 'USD', balance: '100.00', available: '100.00', held: '0.00' };

beforeEach(() => {
  request.mockReset();
  rt.connection = { status: 'online' };
  rt.transferStatuses = {};
  rt.liveActivity = [];
  rt.epoch = 0;
  rt.wallets = null;
});

describe('ConnectionBadgeView', () => {
  const view = (state: ConnectionState, now = 0) => render(<ConnectionBadgeView state={state} now={now} onRetry={() => {}} />);
  it('shows Live, reconnecting countdown with retry button, offline and expired states', () => {
    view({ status: 'online' });
    expect(screen.getByRole('status').textContent).toContain('Наживо');
    cleanupAll();
    view({ status: 'reconnecting', attempt: 2, nextRetryAt: 5000 }, 2000);
    expect(screen.getByRole('status').textContent).toContain('за 3 с');
    expect(screen.getByRole('button', { name: 'Спробувати зараз' })).toBeTruthy();
    cleanupAll();
    view({ status: 'offline' });
    expect(screen.getByRole('status').textContent).toContain('Офлайн');
    cleanupAll();
    view({ status: 'unauthorized' });
    expect(screen.getByRole('link', { name: 'Увійти' })).toBeTruthy();
  });
  it('is an aria-live region', () => {
    view({ status: 'online' });
    expect(screen.getByRole('status').getAttribute('aria-live')).toBe('polite');
  });
});
function cleanupAll() {
  document.body.innerHTML = '';
}

function fill(to = 'bob@example.com', amount = '20.00') {
  fireEvent.change(screen.getByLabelText(/Email отримувача/), { target: { value: to } });
  fireEvent.change(screen.getByLabelText(/^Сума/), { target: { value: amount } });
}
const submit = () => fireEvent.submit(screen.getByRole('form', { name: 'Переказ' }));
const keyOf = (call: number) => (request.mock.calls[call][1] as { headers: Record<string, string> }).headers['Idempotency-Key'];

describe('TransferForm', () => {
  it('blocks a double submit: one request while the first is pending', async () => {
    let resolve!: (v: unknown) => void;
    request.mockImplementation(() => new Promise((r) => (resolve = r)));
    render(<TransferForm initialWallets={[wallet]} />);
    fill();
    submit();
    submit();
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ id: 'tr-1', state: 'CREATED' }));
  });

  it('retries an unknown outcome with the SAME Idempotency-Key, then uses a new key for a new transfer', async () => {
    request
      .mockRejectedValueOnce(new BffError(null, 'Немає зʼєднання з сервером'))
      .mockResolvedValueOnce({ id: 'tr-1', state: 'CREATED' })
      .mockResolvedValueOnce({ id: 'tr-2', state: 'CREATED' });
    render(<TransferForm initialWallets={[wallet]} />);
    fill();
    submit();
    await screen.findByText(/Результат невідомий/);
    submit(); // explicit retry
    await screen.findByText(/Переказ tr-1/);
    expect(keyOf(1)).toBe(keyOf(0));
    fill('bob@example.com', '5.00');
    submit();
    await screen.findByText(/Переказ tr-2/);
    expect(keyOf(2)).not.toBe(keyOf(0));
  });

  it('uses a new key when the amount changed after an unknown outcome', async () => {
    request.mockRejectedValueOnce(new BffError(504, 'Таймаут')).mockResolvedValueOnce({ id: 'tr-1', state: 'CREATED' });
    render(<TransferForm initialWallets={[wallet]} />);
    fill();
    submit();
    await screen.findByText(/Результат невідомий/);
    fill('bob@example.com', '21.00');
    submit();
    await screen.findByText(/Переказ tr-1/);
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it('shows a definite rejection without the "unknown outcome" hint', async () => {
    request.mockRejectedValueOnce(new BffError(422, 'Недостатньо коштів'));
    render(<TransferForm initialWallets={[wallet]} />);
    fill();
    submit();
    expect(await screen.findByText(/Недостатньо коштів/)).toBeTruthy();
    expect(screen.queryByText(/Результат невідомий/)).toBeNull();
  });

  it('validates the amount client side and sends nothing', () => {
    render(<TransferForm initialWallets={[wallet]} />);
    fill('bob@example.com', '20.001');
    submit();
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('знаків після крапки');
  });

  it('follows transfer.status pushes and shows the failure reason', async () => {
    request.mockResolvedValueOnce({ id: 'tr-1', state: 'CREATED' });
    const { rerender } = render(<TransferForm initialWallets={[wallet]} />);
    fill();
    submit();
    await screen.findByText(/Переказ tr-1/);
    rt.transferStatuses = { 'tr-1': { state: 'HELD', reason: null } };
    rerender(<TransferForm initialWallets={[wallet]} />);
    expect(screen.getAllByText('Кошти зарезервовано').length).toBeGreaterThan(0);
    rt.transferStatuses = { 'tr-1': { state: 'FAILED', reason: 'RECIPIENT_NOT_FOUND' } };
    rerender(<TransferForm initialWallets={[wallet]} />);
    expect(screen.getByText(/RECIPIENT_NOT_FOUND/)).toBeTruthy();
  });

  it('falls back to polling GET /transfers/:id when the socket is not online', async () => {
    vi.useFakeTimers();
    try {
      rt.connection = { status: 'reconnecting', attempt: 1, nextRetryAt: 0 };
      request.mockImplementation(async (path: string) =>
        path === '/transfers' ? { id: 'tr-1', state: 'CREATED' } : { id: 'tr-1', state: 'COMPLETED' },
      );
      render(<TransferForm initialWallets={[wallet]} />);
      fill();
      submit();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(request).toHaveBeenCalledWith('/transfers/tr-1');
      expect(screen.getAllByText('Виконано').length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

const item = (id: string, type = 'transfer.created') => ({ id, type, transferId: 't', billId: null, payload: { amount: '1.00', currency: 'USD' }, occurredAt: '2026-12-17T10:00:00Z' });

describe('ActivityFeed', () => {
  it('shows an empty state', () => {
    render(<ActivityFeed initial={{ items: [] }} />);
    expect(screen.getByText('Подій поки немає.')).toBeTruthy();
  });

  it('prepends live pushes and dedupes by id', () => {
    const initial = { items: [item('1') as never] };
    const { rerender } = render(<ActivityFeed initial={initial} />);
    rt.liveActivity = [item('2'), item('1')];
    rerender(<ActivityFeed initial={initial} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('filter chip re-queries with type=', async () => {
    request.mockResolvedValueOnce({ items: [item('7', 'transfer.failed')] });
    render(<ActivityFeed initial={{ items: [item('1') as never] }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Переказ не вдався' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith('/activity?limit=20&type=transfer.failed'));
    await screen.findByText(/Переказ не вдався/, { selector: 'strong' });
  });

  it('load more uses the before cursor', async () => {
    request.mockResolvedValueOnce({ items: [item('0')] });
    render(<ActivityFeed initial={{ items: [item('1') as never], nextBefore: '1' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Показати ще' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith('/activity?limit=20&before=1'));
  });

  it('renders payload text as text, never as HTML', () => {
    const evil = { ...item('1'), payload: { amount: '<img src=x onerror=alert(1)>', currency: '' } };
    const { container } = render(<ActivityFeed initial={{ items: [evil as never] }} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<img src=x');
  });

  it('shows an error box when loading fails', async () => {
    request.mockRejectedValueOnce(new BffError(502, 'Сервіс недоступний'));
    render(<ActivityFeed initial={{ items: [] }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Переказ виконано' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Сервіс недоступний');
  });
});

import { AuthForm } from '@/components/AuthForm';

describe('AuthForm', () => {
  it('posts credentials to /auth/login and navigates only to a safe next path', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, search: '?next=//evil.com' });
    request.mockResolvedValueOnce({});
    render(<AuthForm mode="login" />);
    fireEvent.change(screen.getByPlaceholderText('Email'), { target: { value: 'a@b.co' } });
    fireEvent.change(screen.getByPlaceholderText('Пароль'), { target: { value: 'pw' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Увійти' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.submit(screen.getByRole('button', { name: 'Увійти' }).closest('form')!);
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/wallets'));
    expect(request).toHaveBeenCalledWith('/auth/login', { method: 'POST', body: { email: 'a@b.co', password: 'pw' } });
    vi.unstubAllGlobals();
  });

  it('shows a generic message for a 401', async () => {
    request.mockRejectedValueOnce(new BffError(401, 'Unauthorized'));
    render(<AuthForm mode="login" />);
    fireEvent.change(screen.getByPlaceholderText('Email'), { target: { value: 'a@b.co' } });
    fireEvent.change(screen.getByPlaceholderText('Пароль'), { target: { value: 'pw' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Увійти' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.submit(screen.getByRole('button', { name: 'Увійти' }).closest('form')!);
    expect((await screen.findByRole('alert')).textContent).toBe('Невірний email або пароль');
  });
});

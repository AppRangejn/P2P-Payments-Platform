import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SplitBillDetail } from '@/components/split/SplitBillDetail';
import { SplitBillForm } from '@/components/split/SplitBillForm';
import { BffError } from '@/lib/bff-client';
import type { ConnectionState } from '@/lib/realtime/client';
import { parseActivityItem } from '@/lib/realtime/messages';
import type { WalletView } from '@/lib/realtime/stores';
import { buildBillBody, customTotal, type BillView } from '@/lib/split';

const request = vi.fn();
const rt = {
  connection: { status: 'online' } as ConnectionState,
  epoch: 0,
  transferStatuses: {} as Record<string, unknown>,
  liveActivity: [] as unknown[],
};
vi.mock('@/lib/bff-context', () => ({
  useBff: () => ({ request, refreshOnce: vi.fn() }),
}));
vi.mock('@/lib/realtime/RealtimeProvider', () => ({ useRealtime: () => rt }));

const BILL = '11111111-1111-4111-8111-111111111111';
const wallet: WalletView = {
  id: 'w1',
  currency: 'USD',
  balance: '100.00',
  available: '100.00',
  held: '0.00',
};
const bill = (over: Partial<BillView> = {}): BillView => ({
  id: BILL,
  role: 'participant',
  initiatorEmail: 'alice@example.com',
  currency: 'USD',
  total: '90.01',
  paid: '0.00',
  title: 'Dinner',
  dueAt: null,
  status: 'PENDING',
  participantCount: 3,
  paidCount: 0,
  createdAt: '2026-12-17T10:00:00Z',
  shares: [
    {
      id: 's1',
      participantEmail: 'bob@example.com',
      amount: '30.01',
      currency: 'USD',
      status: 'UNPAID',
      paidAt: null,
      transferId: null,
    },
  ],
  ...over,
});

beforeEach(() => {
  request.mockReset();
  rt.connection = { status: 'online' };
  rt.epoch = 0;
  rt.transferStatuses = {};
  rt.liveActivity = [];
  Object.defineProperty(window, 'location', {
    value: { assign: vi.fn() },
    writable: true,
  });
});

describe('buildBillBody', () => {
  const base = {
    currency: 'USD',
    title: ' Dinner ',
    dueAt: '',
    mode: 'equal' as const,
    total: '90.01',
    participants: [
      { email: 'a@x.io', amount: '' },
      { email: 'b@x.io', amount: '' },
    ],
  };
  it('builds an equal split without per-person amounts', () => {
    expect(buildBillBody(base)).toEqual({
      body: {
        currency: 'USD',
        title: 'Dinner',
        total: '90.01',
        participants: [{ email: 'a@x.io' }, { email: 'b@x.io' }],
      },
    });
  });
  it('requires an amount for every participant in custom mode', () => {
    const r = buildBillBody({
      ...base,
      mode: 'custom',
      participants: [
        { email: 'a@x.io', amount: '10.00' },
        { email: 'b@x.io', amount: '' },
      ],
    });
    expect('error' in r).toBe(true);
  });
  it('rejects duplicate emails, bad amounts and past due dates', () => {
    expect(
      'error' in
        buildBillBody({
          ...base,
          participants: [
            { email: 'a@x.io', amount: '' },
            { email: 'A@x.io', amount: '' },
          ],
        }),
    ).toBe(true);
    expect('error' in buildBillBody({ ...base, total: '10.001' })).toBe(true);
    expect(
      'error' in buildBillBody({ ...base, dueAt: '2020-01-01T00:00' }),
    ).toBe(true);
  });
  it('sums custom shares with integer math', () => {
    expect(
      customTotal(
        [
          { email: '', amount: '0.10' },
          { email: '', amount: '0.20' },
        ],
        'USD',
      ),
    ).toBe('0.30');
  });
});

describe('parseActivityItem (split events)', () => {
  const raw = {
    id: '5',
    type: 'split.paid',
    transferId: null,
    billId: BILL,
    payload: {},
    occurredAt: 'x',
  };
  it('accepts a bill-level item with null transferId', () => {
    expect(parseActivityItem(raw)?.billId).toBe(BILL);
  });
  it('drops items with neither id or with a malformed bill id', () => {
    expect(parseActivityItem({ ...raw, billId: null })).toBeNull();
    expect(parseActivityItem({ ...raw, billId: '../x' })).toBeNull();
  });
});

describe('SplitBillForm', () => {
  const fill = (email = 'bob@example.com', total = '90.01') => {
    fireEvent.change(screen.getByLabelText('Email учасника 1'), {
      target: { value: email },
    });
    fireEvent.change(screen.getByLabelText(/Загальна сума/), {
      target: { value: total },
    });
  };
  const submit = () =>
    fireEvent.submit(
      screen.getByRole('form', { name: 'Новий спільний рахунок' }),
    );
  const keyOf = (n: number) =>
    (request.mock.calls[n][1] as { headers: Record<string, string> }).headers[
      'Idempotency-Key'
    ];

  it('reuses the key after an unknown outcome and issues a new one after a changed body', async () => {
    request
      .mockRejectedValueOnce(new BffError(503, 'down'))
      .mockRejectedValueOnce(new BffError(null as never, 'net'));
    request.mockResolvedValueOnce({ id: BILL });
    render(<SplitBillForm />);
    fill();
    submit();
    await screen.findByText(/Результат невідомий/);
    submit();
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(keyOf(1)).toBe(keyOf(0));
    fill('bob@example.com', '91.00');
    submit();
    await waitFor(() =>
      expect(window.location.assign).toHaveBeenCalledWith(`/split/${BILL}`),
    );
    expect(keyOf(2)).not.toBe(keyOf(0));
  });

  it('sends nothing on invalid input', () => {
    render(<SplitBillForm />);
    fill('bob@example.com', '1.234');
    submit();
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('ignores a second submit while one is in flight', async () => {
    request.mockReturnValue(new Promise(() => {}));
    render(<SplitBillForm />);
    fill();
    submit();
    submit();
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('SplitBillDetail', () => {
  it('offers payment only to a participant for their unpaid share', () => {
    render(<SplitBillDetail initial={bill()} wallets={[wallet]} />);
    expect(
      screen.getByRole('button', { name: 'Сплатити свою частку' }),
    ).toBeTruthy();
    expect(screen.queryByText(/carol/)).toBeNull();
  });
  it('shows no pay button to the initiator or for a paid share', () => {
    const { unmount } = render(
      <SplitBillDetail
        initial={bill({ role: 'initiator' })}
        wallets={[wallet]}
      />,
    );
    expect(screen.queryByRole('button', { name: /Сплатити/ })).toBeNull();
    unmount();
    const paid = bill();
    paid.shares[0].status = 'PAID';
    render(<SplitBillDetail initial={paid} wallets={[wallet]} />);
    expect(screen.queryByRole('button', { name: /Сплатити/ })).toBeNull();
  });
  it('lists only wallets in the bill currency', () => {
    render(
      <SplitBillDetail
        initial={bill()}
        wallets={[wallet, { ...wallet, id: 'w2', currency: 'EUR' }]}
      />,
    );
    expect(screen.getAllByRole('option')).toHaveLength(1);
  });
  it('pays with an Idempotency-Key and shows saga progress', async () => {
    request.mockResolvedValueOnce({ id: 'tr-1', state: 'CREATED' });
    render(<SplitBillDetail initial={bill()} wallets={[wallet]} />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Сплатити свою частку' }),
    );
    await screen.findByText('Створено', { selector: 'strong' });
    const [path, opts] = request.mock.calls[0] as [
      string,
      { headers: Record<string, string>; body: unknown },
    ];
    expect(path).toBe(`/split-bills/${BILL}/shares/s1/pay`);
    expect(opts.headers['Idempotency-Key']).toMatch(/[0-9a-f-]{36}/);
    expect(opts.body).toEqual({ fromWalletId: 'w1' });
  });
  it('refetches the bill when the transfer completes', async () => {
    request.mockResolvedValueOnce({ id: 'tr-1', state: 'CREATED' });
    const paid = bill({ status: 'SETTLED' });
    paid.shares[0].status = 'PAID';
    request.mockResolvedValueOnce(paid);
    const { rerender } = render(
      <SplitBillDetail initial={bill()} wallets={[wallet]} />,
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Сплатити свою частку' }),
    );
    await screen.findByText('Створено', { selector: 'strong' });
    rt.transferStatuses = { 'tr-1': { state: 'COMPLETED', reason: null } };
    rerender(<SplitBillDetail initial={bill()} wallets={[wallet]} />);
    await screen.findByText(/Закрито/);
    expect(request).toHaveBeenLastCalledWith(`/split-bills/${BILL}`);
  });

  // Review finding (ultrareview): the initiator was handed participants'
  // transfer ids; GET /transfers/:id is 404 for them (not the owner), so the
  // row sat on "Створено" and the browser polled a 404 forever.
  it("the initiator never follows a participant's transfer (no polling of a foreign id)", async () => {
    vi.useFakeTimers();
    try {
      const b = bill({ role: 'initiator' });
      b.shares[0].transferId = 'tr-of-bob';
      render(<SplitBillDetail initial={b} wallets={[wallet]} />);
      expect(screen.queryByText('Створено')).toBeNull();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(request).not.toHaveBeenCalledWith('/transfers/tr-of-bob');
    } finally {
      vi.useRealTimers();
    }
  });
  it('the initiator refreshes the bill when a split.paid event for it arrives', async () => {
    const b = bill({ role: 'initiator' });
    b.shares[0].transferId = 'tr-of-bob';
    const paid = bill({ role: 'initiator', status: 'SETTLED' });
    paid.shares[0].status = 'PAID';
    request.mockResolvedValue(paid);
    const { rerender } = render(
      <SplitBillDetail initial={b} wallets={[wallet]} />,
    );
    expect(request).not.toHaveBeenCalled();
    rt.liveActivity = [
      {
        id: '7',
        type: 'split.paid',
        transferId: null,
        billId: BILL,
        payload: {},
        occurredAt: '2026-12-17T10:00:00Z',
      },
    ];
    rerender(<SplitBillDetail initial={b} wallets={[wallet]} />);
    await screen.findByText(/Закрито/);
    expect(request).toHaveBeenCalledWith(`/split-bills/${BILL}`);
  });
  it('an event about another bill does not trigger a refetch', () => {
    const b = bill({ role: 'initiator' });
    const { rerender } = render(
      <SplitBillDetail initial={b} wallets={[wallet]} />,
    );
    rt.liveActivity = [
      {
        id: '8',
        type: 'split.paid',
        transferId: null,
        billId: '99999999-9999-4999-8999-999999999999',
        payload: {},
        occurredAt: '2026-12-17T10:00:00Z',
      },
    ];
    rerender(<SplitBillDetail initial={b} wallets={[wallet]} />);
    expect(request).not.toHaveBeenCalled();
  });
});

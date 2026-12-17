import { render } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActivityFeed } from '@/components/ActivityFeed';

// Hydration regression: the server (UTC container) and the browser (user time
// zone) must render identical first-pass text, otherwise React throws #425/#422.
vi.mock('@/lib/bff-context', () => ({
  useBff: () => ({ request: vi.fn(), refreshOnce: vi.fn() }),
}));
vi.mock('@/lib/realtime/RealtimeProvider', () => ({
  useRealtime: () => ({ liveActivity: [], noteActivity: vi.fn(), epoch: 0 }),
}));

const initial = {
  items: [
    {
      id: '1',
      type: 'transfer.created',
      transferId: 't',
      billId: null,
      payload: { amount: '1.00', currency: 'USD' },
      occurredAt: '2026-12-17T15:03:11Z',
    },
  ],
};

const realTz = process.env.TZ;
afterEach(() => {
  if (realTz === undefined) delete process.env.TZ;
  else process.env.TZ = realTz;
});

describe('time rendering is hydration-safe', () => {
  it('server render is identical in every process time zone (UTC, explicit)', () => {
    process.env.TZ = 'Asia/Tokyo';
    const tokyo = renderToString(<ActivityFeed initial={initial as never} />);
    process.env.TZ = 'America/Los_Angeles';
    const la = renderToString(<ActivityFeed initial={initial as never} />);
    expect(tokyo).toBe(la);
    expect(tokyo).toContain('15:03:11');
  });

  it('after mount the browser switches to the user local time', () => {
    process.env.TZ = 'Asia/Tokyo';
    const { container } = render(<ActivityFeed initial={initial as never} />);
    // 15:03:11 UTC is 00:03:11 (next day) in Tokyo.
    expect(container.textContent).toContain('00:03:11');
    expect(container.querySelector('time')?.getAttribute('datetime')).toBe(
      '2026-12-17T15:03:11Z',
    );
  });
});

'use client';

import { useEffect, useState } from 'react';
import { useBff } from './bff-context';
import { useRealtime } from './realtime/RealtimeProvider';

export interface TransferView {
  id: string;
  state: string;
  failureReason?: string | null;
}

const TERMINAL = new Set(['COMPLETED', 'FAILED']);

/**
 * Follows one transfer: WebSocket pushes first, with a polling fallback (slow
 * while the socket is online, faster when it is not, plus catch-up after a
 * reconnect). Shared by the transfer form and the split-bill share payment.
 */
export function useTransferProgress(initial: TransferView | null) {
  const bff = useBff();
  const rt = useRealtime();
  const [transfer, setTransfer] = useState<TransferView | null>(initial);

  const pushed = transfer ? rt.transferStatuses[transfer.id] : undefined;
  const state = pushed?.state ?? transfer?.state ?? null;
  const terminal = state !== null && TERMINAL.has(state);
  const reason = pushed?.reason ?? transfer?.failureReason ?? null;
  const online = rt.connection.status === 'online';

  useEffect(() => {
    if (!transfer || terminal) return;
    let stopped = false;
    let delay = online ? 5000 : 1500;
    let timer: number;
    const tick = async () => {
      try {
        const t = await bff.request<TransferView>(`/transfers/${transfer.id}`);
        if (!stopped)
          setTransfer((cur) =>
            cur && cur.id === t.id ? { ...cur, ...t } : cur,
          );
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

  return { transfer, setTransfer, state, terminal, reason };
}

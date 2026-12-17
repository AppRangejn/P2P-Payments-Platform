'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useBff } from '../bff-context';
import {
  RealtimeClient,
  type ConnectionState,
  type SocketLike,
} from './client';
import type { ActivityItem, ServerMessage, TransferStatusMsg } from './messages';
import {
  applyBalance,
  maxId,
  mergeActivity,
  rememberTransfer,
  type VersionMap,
  type WalletView,
} from './stores';

// Bounds for a tab that stays open for days (live pushes are only a cache; a reload refetches).
const MAX_LIVE_ACTIVITY = 200;
const MAX_TRACKED_TRANSFERS = 50;

interface RealtimeValue {
  connection: ConnectionState;
  retryNow(): void;
  /** Increments after every (re)connect; effects depend on it to refetch. */
  epoch: number;
  wallets: WalletView[] | null;
  seedWallets(list: WalletView[]): void;
  /** Replace after a REST action (new wallet, deposit) so the UI is current at once. */
  replaceWallets(list: WalletView[]): void;
  transferStatuses: Record<string, TransferStatusMsg>;
  liveActivity: ActivityItem[];
  /** Tell the store which feed rows the UI already shows (resume cursor). */
  noteActivity(items: ActivityItem[]): void;
}

const Ctx = createContext<RealtimeValue | null>(null);

/**
 * Owns the single WebSocket of the authenticated area. All live state lives
 * here so every page (wallets, transfer, feed) sees the same data and the
 * connection survives navigation.
 */
export function RealtimeProvider({ children }: { children: React.ReactNode }) {
  const bff = useBff();
  const [connection, setConnection] = useState<ConnectionState>({ status: 'connecting' });
  const [epoch, setEpoch] = useState(0);
  const [wallets, setWallets] = useState<WalletView[] | null>(null);
  const [transferStatuses, setTransferStatuses] = useState<Record<string, TransferStatusMsg>>({});
  const [liveActivity, setLiveActivity] = useState<ActivityItem[]>([]);
  const versions = useRef<VersionMap>({});
  const lastActivity = useRef('0');
  const clientRef = useRef<RealtimeClient | null>(null);

  const noteActivity = useCallback((items: ActivityItem[]) => {
    lastActivity.current = maxId(items.map((i) => i.id), lastActivity.current);
  }, []);

  useEffect(() => {
    const onMessage = (msg: ServerMessage) => {
      switch (msg.type) {
        case 'balance.changed':
          setWallets((cur) => {
            if (!cur) return cur;
            const r = applyBalance(cur, versions.current, msg);
            versions.current = r.versions;
            return r.wallets;
          });
          break;
        case 'transfer.status':
          setTransferStatuses((cur) => rememberTransfer(cur, msg, MAX_TRACKED_TRANSFERS));
          break;
        case 'activity':
          lastActivity.current = maxId([msg.item.id], lastActivity.current);
          setLiveActivity((cur) => mergeActivity(cur, [msg.item], MAX_LIVE_ACTIVITY));
          break;
        default:
          break;
      }
    };

    const client = new RealtimeClient(
      {
        fetchTicket: () =>
          bff.request<{ ticket: string; url: string }>('/realtime/ticket', { method: 'POST' }),
        refreshSession: () => bff.refreshOnce(),
        createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
        isOnline: () => navigator.onLine,
        lastActivityId: () => lastActivity.current,
        setTimer: (fn, ms) => window.setTimeout(fn, ms),
        clearTimer: (h) => window.clearTimeout(h as number),
        now: () => Date.now(),
        rand: Math.random,
      },
      {
        onState: setConnection,
        onMessage,
        onConnected: () => setEpoch((e) => e + 1),
      },
    );
    clientRef.current = client;
    const online = () => client.notifyOnline();
    const offline = () => client.notifyOffline();
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    client.start();
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      client.stop();
      clientRef.current = null;
    };
  }, [bff]);

  // Every (re)connect: refetch wallets so state is current, not just the pushes we caught.
  useEffect(() => {
    if (epoch === 0) return;
    let cancelled = false;
    bff
      .request<WalletView[]>('/wallets')
      .then((list) => {
        if (!cancelled) setWallets(list);
      })
      .catch(() => {
        // keep the last known state; the badge already tells the user the link was down
      });
    return () => {
      cancelled = true;
    };
  }, [epoch, bff]);

  const seedWallets = useCallback((list: WalletView[]) => {
    setWallets((cur) => cur ?? list);
  }, []);

  const value = useMemo<RealtimeValue>(
    () => ({
      connection,
      retryNow: () => clientRef.current?.retryNow(),
      epoch,
      wallets,
      seedWallets,
      replaceWallets: setWallets,
      transferStatuses,
      liveActivity,
      noteActivity,
    }),
    [connection, epoch, wallets, seedWallets, transferStatuses, liveActivity, noteActivity],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useRealtime(): RealtimeValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('RealtimeProvider missing');
  return v;
}

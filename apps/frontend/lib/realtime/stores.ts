import { minorToMajor } from '../money';
import type { ActivityItem, BalanceChangedMsg } from './messages';

/** Wallet as returned by BFF `/wallets` (major-unit decimal strings). */
export interface WalletView {
  id: string;
  ownerId?: string;
  currency: string;
  balance: string;
  available: string;
  held: string;
}

/** wallet id -> highest balance.changed streamVersion applied so far. */
export type VersionMap = Record<string, number>;

/**
 * Apply a `balance.changed` push to the wallet list. A push whose
 * streamVersion is not newer than the last applied one for that account is
 * dropped (pushes can arrive out of order or twice after a reconnect).
 * accountId == wallet id. Unknown wallets are ignored (the list is refetched
 * on every reconnect; creating a wallet adds it through that path).
 */
export function applyBalance(
  wallets: WalletView[],
  versions: VersionMap,
  msg: BalanceChangedMsg,
): { wallets: WalletView[]; versions: VersionMap; applied: boolean } {
  const last = versions[msg.accountId] ?? -1;
  if (msg.streamVersion <= last) return { wallets, versions, applied: false };
  const idx = wallets.findIndex((w) => w.id === msg.accountId);
  if (idx < 0) return { wallets, versions, applied: false };
  const next = wallets.slice();
  next[idx] = {
    ...wallets[idx],
    balance: minorToMajor(msg.postedMinor, msg.currency),
    held: minorToMajor(msg.heldMinor, msg.currency),
    available: minorToMajor(msg.availableMinor, msg.currency),
  };
  return {
    wallets: next,
    versions: { ...versions, [msg.accountId]: msg.streamVersion },
    applied: true,
  };
}

/** Compare feed cursors (bigserial as decimal strings) without Number(). */
export function compareIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Merge items into a newest-first list, deduped by id. `limit` keeps only the
 * newest N: live pushes accumulate for as long as a tab stays open, so they
 * must be bounded (paged history in the feed is not capped).
 */
export function mergeActivity(
  current: ActivityItem[],
  incoming: ActivityItem[],
  limit = Infinity,
): ActivityItem[] {
  const byId = new Map<string, ActivityItem>();
  for (const it of current) byId.set(it.id, it);
  for (const it of incoming) if (!byId.has(it.id)) byId.set(it.id, it);
  const sorted = [...byId.values()].sort((a, b) => compareIds(b.id, a.id));
  return sorted.length > limit ? sorted.slice(0, limit) : sorted;
}

/**
 * Remembers the latest status per transfer, evicting the oldest-inserted
 * entries beyond `max` (a tab open for days sees an unbounded stream of ids).
 * An update of a known transfer moves it to the newest position.
 */
export function rememberTransfer<T extends { transferId: string }>(
  current: Record<string, T>,
  msg: T,
  max: number,
): Record<string, T> {
  const next = { ...current };
  delete next[msg.transferId]; // re-insert below so it counts as the newest
  next[msg.transferId] = msg;
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - max))) delete next[k];
  return next;
}

export function maxId(ids: string[], start = '0'): string {
  return ids.reduce((m, id) => (compareIds(id, m) > 0 ? id : m), start);
}

import { Currency } from '../domain';

/**
 * System accounts (`external` = money entering/leaving through the mock bank
 * rails, `fx` = conversion pool) are the counterparty of many operations.
 * A single row per currency would be locked by every deposit/withdrawal in
 * the system and serialise them all ("hot account"). Each one is therefore
 * split into SYSTEM_SHARDS rows; a wallet always uses the same shard (stable
 * ordering per wallet), different wallets spread across shards. The logical
 * balance of `external:USD` is the sum of its shards; double entry and the
 * global zero-sum check are unaffected.
 *
 * Changing SYSTEM_SHARDS requires a migration that opens the new shards.
 */
export const SYSTEM_SHARDS = 8;

export type SystemAccountKind = 'external' | 'fx';

/** Stable FNV-1a hash of the wallet id -> shard (also frozen in the backfill migration). */
export function shardFor(accountId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < accountId.length; i++) {
    hash ^= accountId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % SYSTEM_SHARDS;
}

export function systemAccountCode(
  kind: SystemAccountKind,
  currency: Currency,
  shard: number,
): string {
  return `${kind}:${currency}:${shard}`;
}

import { describe, expect, it } from 'vitest';
import { parseServerMessage } from '@/lib/realtime/messages';
import { applyBalance, mergeActivity, rememberTransfer, type WalletView } from '@/lib/realtime/stores';

const balance = (over: Record<string, unknown> = {}) => ({
  type: 'balance.changed',
  accountId: 'w1',
  currency: 'USD',
  postedMinor: '12345',
  heldMinor: '100',
  availableMinor: '12245',
  streamVersion: 5,
  ...over,
});

describe('parseServerMessage', () => {
  it('parses known messages', () => {
    expect(parseServerMessage(JSON.stringify({ type: 'ready', lastActivityId: '42' }))).toEqual({ type: 'ready', lastActivityId: '42' });
    expect(parseServerMessage(JSON.stringify(balance()))?.type).toBe('balance.changed');
  });
  it('drops unknown, malformed and wrongly typed messages', () => {
    expect(parseServerMessage('not json')).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: 'surprise' }))).toBeNull();
    expect(parseServerMessage(JSON.stringify([1, 2]))).toBeNull();
    expect(parseServerMessage(JSON.stringify(balance({ postedMinor: 12345 })))).toBeNull(); // number, not string
    expect(parseServerMessage(JSON.stringify(balance({ postedMinor: '1.5' })))).toBeNull();
    expect(parseServerMessage(JSON.stringify({ type: 'activity', item: { id: 'x' } }))).toBeNull();
    expect(parseServerMessage('x'.repeat(70_000))).toBeNull();
  });
});

const wallets: WalletView[] = [{ id: 'w1', currency: 'USD', balance: '0.00', available: '0.00', held: '0.00' }];

describe('applyBalance', () => {
  it('converts minor to major and records the version', () => {
    const msg = parseServerMessage(JSON.stringify(balance()))!;
    const r = applyBalance(wallets, {}, msg as never);
    expect(r.applied).toBe(true);
    expect(r.wallets[0]).toMatchObject({ balance: '123.45', held: '1.00', available: '122.45' });
    expect(r.versions).toEqual({ w1: 5 });
  });
  it('ignores older or equal streamVersion', () => {
    const newer = applyBalance(wallets, {}, parseServerMessage(JSON.stringify(balance({ streamVersion: 7, postedMinor: '700' }))) as never);
    const stale = applyBalance(newer.wallets, newer.versions, parseServerMessage(JSON.stringify(balance({ streamVersion: 6, postedMinor: '600' }))) as never);
    expect(stale.applied).toBe(false);
    expect(stale.wallets[0].balance).toBe('7.00');
    const dup = applyBalance(newer.wallets, newer.versions, parseServerMessage(JSON.stringify(balance({ streamVersion: 7 }))) as never);
    expect(dup.applied).toBe(false);
  });
  it('ignores wallets the user does not have in the list', () => {
    const r = applyBalance(wallets, {}, parseServerMessage(JSON.stringify(balance({ accountId: 'other' }))) as never);
    expect(r.applied).toBe(false);
  });
});

describe('mergeActivity', () => {
  const item = (id: string) => ({ id, type: 'transfer.created' as const, transferId: 't', billId: null, payload: {}, occurredAt: '2026-12-17T10:00:00Z' });
  it('dedupes by id and sorts newest first (numeric, not lexical)', () => {
    const out = mergeActivity([item('9'), item('10')], [item('10'), item('11'), item('2')]);
    expect(out.map((i) => i.id)).toEqual(['11', '10', '9', '2']);
  });

  it('keeps only the newest `limit` items so a long-lived tab cannot grow without bound', () => {
    const many = Array.from({ length: 500 }, (_, i) => item(String(i + 1)));
    const out = mergeActivity([], many, 200);
    expect(out).toHaveLength(200);
    expect(out[0].id).toBe('500');
    expect(out[199].id).toBe('301');
  });
});

describe('rememberTransfer', () => {
  it('stores the latest status per transfer and evicts the oldest beyond the cap', () => {
    let map: Record<string, { transferId: string; state: string }> = {};
    for (let i = 0; i < 60; i++) map = rememberTransfer(map, { transferId: `t${i}`, state: 'CREATED' }, 50);
    expect(Object.keys(map)).toHaveLength(50);
    expect(map.t0).toBeUndefined();
    expect(map.t59).toBeDefined();
    // an update of a known transfer replaces it and does not evict others
    map = rememberTransfer(map, { transferId: 't59', state: 'COMPLETED' }, 50);
    expect(map.t59.state).toBe('COMPLETED');
    expect(Object.keys(map)).toHaveLength(50);
  });
});

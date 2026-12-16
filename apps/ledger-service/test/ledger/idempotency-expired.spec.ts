import { ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { LedgerStore } from '../../src/ledger/infrastructure/ledger-store';

/**
 * A stored idempotency record can vanish between the ON CONFLICT claim and
 * the replay SELECT when the retention job deletes an expired key. That must
 * be a retryable 409, never a crash (500) and never a silent second execution.
 */
describe('LedgerStore.execute: idempotency key purged mid-request', () => {
  it('answers 409 and executes nothing', async () => {
    const decide = jest.fn();
    const manager = {
      query: jest
        .fn()
        .mockResolvedValueOnce([]) // SET LOCAL timeouts
        .mockResolvedValueOnce([]) // claim: conflict, nothing inserted
        .mockResolvedValueOnce([]), // replay read: row already purged
    };
    const dataSource = {
      transaction: (work: (m: unknown) => Promise<unknown>) => work(manager),
    } as unknown as DataSource;
    const store = new LedgerStore(dataSource, {
      lockTimeoutMs: 1000,
      statementTimeoutMs: 1000,
    });

    await expect(
      store.execute({
        lock: [],
        idempotency: { scope: 'user:x', key: 'k', requestHash: 'h' },
        metadata: { actor: { type: 'system', id: 't' } },
        decide,
      } as never),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(decide).not.toHaveBeenCalled();
    expect(manager.query).toHaveBeenCalledTimes(3);
  });
});

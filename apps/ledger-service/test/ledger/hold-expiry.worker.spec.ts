import { ConfigService } from '@nestjs/config';
import { HoldExpiryWorker } from '../../src/ledger/hold-expiry.worker';
import { LedgerStore } from '../../src/ledger/infrastructure/ledger-store';

/**
 * The job must not let a failing head of the queue hide younger overdue
 * holds (money stays reserved otherwise). Store is faked: the SQL and the
 * lock behaviour are covered by the integration tests.
 */
describe('HoldExpiryWorker batching', () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({
    holdId: `hold-${i}`,
    accountId: `acc-${i}`,
  }));

  function setup(failing: Set<string>) {
    const closed: string[] = [];
    const store = {
      findExpiredHolds: jest.fn(
        async (_now: Date, limit: number, exclude: string[]) =>
          rows
            .filter(
              (r) => !closed.includes(r.holdId) && !exclude.includes(r.holdId),
            )
            .slice(0, limit),
      ),
      execute: jest.fn(async (cmd: { holds: string[] }) => {
        const id = cmd.holds[0];
        if (failing.has(id)) throw new Error('lock timeout');
        closed.push(id);
        return { status: 200, body: { outcome: 'expired' }, replayed: false };
      }),
    };
    const config = {
      get: (k: string) => (k === 'HOLD_EXPIRY_BATCH_SIZE' ? 2 : undefined),
    };
    const worker = new HoldExpiryWorker(
      store as unknown as LedgerStore,
      config as unknown as ConfigService,
    );
    return { worker, store, closed };
  }

  it('reaches younger holds when the oldest batch keeps failing', async () => {
    const { worker, closed } = setup(new Set(['hold-0', 'hold-1']));
    const run = await worker.runOnce();
    expect(closed).toEqual(['hold-2', 'hold-3', 'hold-4']);
    expect(run).toEqual({ expired: 3, skipped: 0, failed: 2 });
  });

  it('terminates when everything fails', async () => {
    const { worker, store } = setup(new Set(rows.map((r) => r.holdId)));
    const run = await worker.runOnce();
    expect(run).toEqual({ expired: 0, skipped: 0, failed: 5 });
    expect(store.execute).toHaveBeenCalledTimes(5); // each hold tried once
  });
});

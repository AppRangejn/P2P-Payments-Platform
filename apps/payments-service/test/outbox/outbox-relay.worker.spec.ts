import { ConfigService } from '@nestjs/config';
import { OutboxRow } from '../../src/outbox/outbox-envelope';
import { OutboxPublisher } from '../../src/outbox/outbox-publisher';
import {
  OutboxRelayStore,
  RelayBatchResult,
} from '../../src/outbox/outbox-relay.store';
import { OutboxRelayWorker } from '../../src/outbox/outbox-relay.worker';

/**
 * Worker orchestration against a fake store that mimics the transaction
 * contract: rows are marked only if `send` resolves. The real SQL (lock,
 * ordering, rollback) is covered by test/integration/outbox-relay.int-spec.ts.
 */
function makeRows(n: number): OutboxRow[] {
  return Array.from({ length: n }, (_, i) => ({
    id: String(i + 1),
    eventId: `evt-${i + 1}`,
    topic: 't',
    messageKey: 'acc',
    type: 'TransferCompleted',
    schemaVersion: 1,
    payload: { n: i + 1 },
    headers: {},
    createdAt: new Date('2026-12-16T10:00:00Z'),
  }));
}

function setup(opts: {
  rows?: number;
  batchSize?: number;
  lockHeld?: boolean;
}) {
  const pending = makeRows(opts.rows ?? 5);
  const sent: string[] = [];
  const publisher = {
    publish: jest.fn(
      async (msgs: Array<{ headers: Record<string, string> }>) => {
        sent.push(...msgs.map((m) => m.headers['event-id']));
      },
    ),
    close: jest.fn(async () => undefined),
  };
  const store = {
    relayBatch: jest.fn(
      async (
        limit: number,
        send: (rows: OutboxRow[]) => Promise<void>,
      ): Promise<RelayBatchResult> => {
        if (opts.lockHeld) return { lockHeld: false, published: 0 };
        const batch = pending.slice(0, limit);
        if (batch.length === 0) return { lockHeld: true, published: 0 };
        await send(batch); // a throw here = rollback: rows stay pending
        pending.splice(0, batch.length);
        return { lockHeld: true, published: batch.length };
      },
    ),
  };
  const config = {
    get: (k: string) =>
      k === 'OUTBOX_RELAY_BATCH_SIZE' ? (opts.batchSize ?? 2) : undefined,
  };
  const worker = new OutboxRelayWorker(
    store as unknown as OutboxRelayStore,
    publisher as unknown as OutboxPublisher,
    config as unknown as ConfigService,
  );
  return { worker, store, publisher, pending, sent };
}

describe('OutboxRelayWorker', () => {
  it('drains the table in id order, batch by batch', async () => {
    const { worker, sent, pending } = setup({ rows: 5, batchSize: 2 });
    const run = await worker.runOnce();
    expect(run).toEqual({ published: 5, batches: 3, lockHeld: true });
    expect(sent).toEqual(['evt-1', 'evt-2', 'evt-3', 'evt-4', 'evt-5']);
    expect(pending).toHaveLength(0);
  });

  it('does nothing when the table is empty', async () => {
    const { worker, publisher } = setup({ rows: 0 });
    expect(await worker.runOnce()).toEqual({
      published: 0,
      batches: 0,
      lockHeld: true,
    });
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('leaves rows unmarked when the send fails, and counts the failure', async () => {
    const { worker, publisher, pending } = setup({ rows: 3, batchSize: 5 });
    publisher.publish.mockRejectedValueOnce(new Error('broker down'));
    await expect(worker.runOnce()).rejects.toThrow('broker down');
    expect(pending).toHaveLength(3);
    expect(worker.consecutiveFailures).toBe(1);
  });

  it('resends the same events after a failure, then resets the counter', async () => {
    const { worker, publisher, sent, pending } = setup({
      rows: 3,
      batchSize: 5,
    });
    publisher.publish.mockRejectedValueOnce(new Error('broker down'));
    await expect(worker.runOnce()).rejects.toThrow();
    await worker.runOnce();
    expect(sent).toEqual(['evt-1', 'evt-2', 'evt-3']);
    expect(pending).toHaveLength(0);
    expect(worker.consecutiveFailures).toBe(0);
  });

  it('never skips a failing head row: later rows wait behind it', async () => {
    const { worker, publisher, sent } = setup({ rows: 3, batchSize: 1 });
    publisher.publish.mockRejectedValue(new Error('poison'));
    await expect(worker.runOnce()).rejects.toThrow();
    await expect(worker.runOnce()).rejects.toThrow();
    expect(sent).toEqual([]); // evt-2/evt-3 never got past evt-1
    expect(publisher.publish).toHaveBeenCalledTimes(2);
  });

  it('reports lockHeld=false when another instance is the relay', async () => {
    const { worker, publisher } = setup({ rows: 3, lockHeld: true });
    expect(await worker.runOnce()).toEqual({
      published: 0,
      batches: 0,
      lockHeld: false,
    });
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('shares one run between overlapping callers', async () => {
    const { worker, store } = setup({ rows: 2, batchSize: 5 });
    const [a, b] = await Promise.all([worker.runOnce(), worker.runOnce()]);
    expect(a).toBe(b);
    expect(store.relayBatch).toHaveBeenCalledTimes(1); // a short batch ends the run
  });

  it('closes the publisher on shutdown after the in-flight run', async () => {
    const { worker, publisher } = setup({ rows: 2, batchSize: 5 });
    const run = worker.runOnce();
    await worker.onApplicationShutdown();
    await run;
    expect(publisher.close).toHaveBeenCalledTimes(1);
  });

  it('starts no new batch once shutdown began', async () => {
    const { worker, store, publisher } = setup({ rows: 10, batchSize: 2 });
    publisher.publish.mockImplementationOnce(async () => {
      void worker.onApplicationShutdown(); // SIGTERM arrives mid-batch
    });
    const run = await worker.runOnce();
    expect(store.relayBatch).toHaveBeenCalledTimes(1);
    expect(run.batches).toBe(1);
  });
});

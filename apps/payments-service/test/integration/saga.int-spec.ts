import { randomUUID } from 'crypto';
import { LedgerClient } from '../../src/ledger-client/ledger-client';
import { SagaExecutor } from '../../src/saga/saga-executor';
import {
  SagaTransfer,
  TransferRepository,
} from '../../src/saga/transfer-repository';
import { TransferWorker } from '../../src/saga/transfer-worker';
import { FakeLedger } from './fake-ledger';
import { TestApp, api, createTestApp } from './helpers';

/**
 * The saga end to end: real HTTP API, real Postgres, real worker/executor/
 * ledger client, and a fake ledger that is idempotent like the real one and
 * can lose answers at the worst moment. "Effects" are counted in the fake, so
 * "exactly one hold/capture" is checked where it matters: in ledger.
 */
const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '33333333-3333-4333-8333-333333333333';
const BOB_ACCOUNT = '44444444-4444-4444-8444-444444444444';

const TERMINAL = `('COMPLETED', 'FAILED')`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('transfer saga (real Postgres + fake ledger)', () => {
  const ledger = new FakeLedger();
  let t: TestApp;
  let alice: string;
  let worker: TransferWorker;
  let repo: TransferRepository;
  let executor: SagaExecutor;

  beforeAll(async () => {
    await ledger.start();
    t = await createTestApp({
      saga: {
        ledgerUrl: ledger.url,
        env: {
          LEDGER_TIMEOUT_MS: '400',
          LEDGER_BREAKER_THRESHOLD: '3',
          LEDGER_BREAKER_OPEN_MS: '150',
          SAGA_MAX_ATTEMPTS: '3',
          WORKER_LEASE_SECONDS: '5',
        },
      },
    });
    alice = t.tokenFor(ALICE);
    worker = t.app.get(TransferWorker);
    repo = t.app.get(TransferRepository);
    executor = t.app.get(SagaExecutor);
  });
  afterAll(async () => {
    await t.close();
    await ledger.stop();
  });
  beforeEach(async () => {
    await t.sql.query('TRUNCATE transfer_steps, transfers, outbox CASCADE');
    ledger.reset();
    ledger.addUser('bob@example.com', BOB_ACCOUNT, BOB);
  });

  const create = async (over: Record<string, unknown> = {}) => {
    const res = await api(
      t.baseUrl,
      'POST',
      '/transfers',
      alice,
      {
        fromWalletId: randomUUID(),
        toWalletIdentifier: 'bob@example.com',
        amount: '50.00',
        currency: 'USD',
        ...over,
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(res.status).toBe(202);
    return res.body.id as string;
  };

  const row = async (id: string): Promise<SagaTransfer> =>
    (await t.sql.query('SELECT * FROM transfers WHERE id = $1', [id]))[0];
  const status = async (id: string) =>
    (await api(t.baseUrl, 'GET', `/transfers/${id}`, alice)).body;
  const events = async (id: string): Promise<string[]> =>
    (
      await t.sql.query(
        'SELECT type FROM outbox WHERE message_key = $1 ORDER BY id',
        [id],
      )
    ).map((r: { type: string }) => r.type);

  /**
   * Runs saga steps one by one (no worker chaining) until the transfer sits
   * in `target`: lets a test stop exactly before a given side effect.
   */
  async function stepTo(id: string, target: string): Promise<void> {
    for (let i = 0; i < 12; i++) {
      const current = await row(id);
      if (current.state === target) {
        // Hand the lease back, as a worker that finished would.
        await t.sql.query(
          'UPDATE transfers SET locked_until = NULL WHERE id = $1',
          [id],
        );
        return;
      }
      await executor.runStep(current);
    }
    throw new Error(`never reached ${target}`);
  }

  /** Drives the worker until every transfer is terminal (skips backoff waits). */
  async function drain(maxTicks = 80): Promise<void> {
    for (let i = 0; i < maxTicks; i++) {
      await t.sql.query(
        `UPDATE transfers SET next_attempt_at = now() WHERE state NOT IN ${TERMINAL}`,
      );
      await worker.tick();
      const open = await t.sql.query(
        `SELECT 1 FROM transfers WHERE state NOT IN ${TERMINAL}`,
      );
      if (open.length === 0) return;
      await sleep(40);
    }
    throw new Error('saga did not reach a terminal state');
  }

  describe('happy paths', () => {
    it('same currency: hold → capture → COMPLETED, one effect each, audit + events', async () => {
      const id = await create();
      await drain();

      expect(await status(id)).toMatchObject({
        status: 'completed',
        state: 'COMPLETED',
        failureReason: null,
        amount: '50.00',
      });
      expect(ledger.effects).toEqual({ hold: 1, capture: 1, release: 0 });
      // The saga talks to ledger with deterministic, per-step keys.
      expect(ledger.requests.filter((r) => r.key).map((r) => r.key)).toEqual([
        `transfer:${id}:hold`,
        `transfer:${id}:capture`,
      ]);
      const steps = (await status(id)).steps.map(
        (s: { step: string }) => s.step,
      );
      expect(steps).toEqual([
        'risk_check',
        'resolve_recipient',
        'place_hold',
        'confirm',
        'capture',
      ]);
      // Every transition produced its event, in order, in the same tx.
      expect(await events(id)).toEqual([
        'TransferCreated',
        'TransferStatusChanged', // RISK_CHECKED
        'TransferStatusChanged', // RESOLVED
        'TransferStatusChanged', // HOLDING
        'TransferStatusChanged', // HELD
        'TransferStatusChanged', // CAPTURING
        'TransferCompleted',
      ]);
    });

    it('cross currency: priced once, ledger gets credit + fx with quoteId = transfer id', async () => {
      const id = await create({ toCurrency: 'UAH' });
      await drain();
      expect(await status(id)).toMatchObject({
        status: 'completed',
        credit: { amount: '2062.50', currency: 'UAH', rate: '41.25' },
      });
      const capture = ledger.requests.find((r) => r.route === 'capture');
      expect(capture?.body).toEqual({
        toAccountId: BOB_ACCOUNT,
        credit: { amount: '2062.50', currency: 'UAH' },
        fx: { rate: '41.25', quoteId: id },
      });
    });

    it('events carry ids and amounts, never the recipient email', async () => {
      const id = await create();
      await drain();
      const payloads = await t.sql.query(
        'SELECT payload::text AS p FROM outbox WHERE message_key = $1',
        [id],
      );
      expect(payloads.map((r: { p: string }) => r.p).join('')).not.toContain(
        'bob@example.com',
      );
    });
  });

  describe('trace context (ADR 0008)', () => {
    const TRACEPARENT =
      '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

    it('every saga event carries the creating request trace, though the worker has no request', async () => {
      const res = await api(
        t.baseUrl,
        'POST',
        '/transfers',
        alice,
        {
          fromWalletId: randomUUID(),
          toWalletIdentifier: 'bob@example.com',
          amount: '50.00',
          currency: 'USD',
        },
        { 'Idempotency-Key': randomUUID(), traceparent: TRACEPARENT },
      );
      const id = res.body.id as string;
      await drain();

      const rows = await t.sql.query(
        'SELECT type, headers FROM outbox WHERE message_key = $1 ORDER BY id',
        [id],
      );
      expect(rows.length).toBeGreaterThan(1);
      for (const r of rows) {
        expect(r.headers.traceparent).toBe(TRACEPARENT);
      }
    });

    it('a transfer created without a trace context emits events without one', async () => {
      const id = await create();
      await drain();
      const rows = await t.sql.query(
        'SELECT headers FROM outbox WHERE message_key = $1',
        [id],
      );
      for (const r of rows) expect(r.headers).not.toHaveProperty('traceparent');
    });
  });

  describe('failures before any money is held (nothing to undo)', () => {
    it('insufficient funds → FAILED, no release needed', async () => {
      ledger.reject.hold = 'INSUFFICIENT_FUNDS';
      const id = await create();
      await drain();
      expect(await status(id)).toMatchObject({
        status: 'failed',
        failureReason: 'insufficient_funds',
      });
      expect(ledger.effects).toEqual({ hold: 0, capture: 0, release: 0 });
      expect(ledger.requests.some((r) => r.route === 'release')).toBe(false);
      expect(await events(id)).toContain('TransferFailed');
    });

    it('unknown recipient → FAILED recipient_unavailable, no hold', async () => {
      const id = await create({ toWalletIdentifier: 'nobody@example.com' });
      await drain();
      expect(await status(id)).toMatchObject({
        status: 'failed',
        failureReason: 'recipient_unavailable',
      });
      expect(ledger.effects.hold).toBe(0);
    });

    it('a step never exposes a ledger error code to the client', async () => {
      ledger.reject.hold = 'INSUFFICIENT_FUNDS';
      const id = await create();
      await drain();
      const body = JSON.stringify(await status(id));
      expect(body).not.toContain('INSUFFICIENT_FUNDS');
    });

    it('past the deadline before holding → FAILED, nothing was held', async () => {
      const id = await create();
      await stepTo(id, 'RESOLVED');
      await t.sql.query(
        `UPDATE transfers SET deadline_at = now() - interval '1 second',
                              next_attempt_at = now(), locked_until = NULL
          WHERE id = $1`,
        [id],
      );
      await drain();
      expect(await status(id)).toMatchObject({
        status: 'failed',
        failureReason: 'deadline_exceeded',
      });
      expect(ledger.effects.hold).toBe(0);
    });
  });

  describe('compensation after the hold', () => {
    it('capture refused (recipient blocked) → hold released → FAILED', async () => {
      ledger.reject.capture = 'ACCOUNT_BLOCKED';
      const id = await create();
      await drain();
      expect(await status(id)).toMatchObject({
        status: 'failed',
        failureReason: 'recipient_unavailable',
      });
      expect(ledger.effects).toEqual({ hold: 1, capture: 0, release: 1 });
      expect(ledger.holds.get(id)?.status).toBe('released');
    });

    it('hold expired in ledger while capturing (HOLD_EXPIRED) → release → FAILED hold_expired', async () => {
      ledger.holdExpired = true;
      const id = await create();
      await drain();
      expect(await status(id)).toMatchObject({
        status: 'failed',
        failureReason: 'hold_expired',
      });
      expect(ledger.holds.get(id)?.status).toBe('released');
      expect(ledger.effects.capture).toBe(0);
    });

    it('hold already closed by ledger (HOLD_NOT_ACTIVE) → FAILED hold_expired, no release call', async () => {
      const id = await create();
      // Run up to CAPTURING, then ledger's expiry job closes the hold.
      await stepTo(id, 'CAPTURING');
      ledger.expireHold(id);
      await drain();
      expect(await status(id)).toMatchObject({
        failureReason: 'hold_expired',
      });
      expect(ledger.requests.some((r) => r.route === 'release')).toBe(false);
    });

    it('release learns the capture had committed → COMPLETED, never FAILED', async () => {
      // Capture is applied but its answer is lost every time.
      ledger.inject('capture', 'drop_after', 50);
      const id = await create();
      for (let i = 0; i < 4; i++) {
        await t.sql.query(
          `UPDATE transfers SET next_attempt_at = now() WHERE id = $1`,
          [id],
        );
        await worker.tick();
      }
      expect((await row(id)).state).toBe('CAPTURING');
      expect(ledger.effects.capture).toBe(1);
      // Force the compensation path (e.g. a bug or an operator decision).
      await t.sql.query(
        `UPDATE transfers SET state = 'COMPENSATING',
                failure_reason = 'deadline_exceeded', next_attempt_at = now(),
                locked_until = NULL WHERE id = $1`,
        [id],
      );
      ledger.clearFaults();
      await drain();
      expect(await status(id)).toMatchObject({
        status: 'completed',
        failureReason: null,
      });
      expect(ledger.effects).toEqual({ hold: 1, capture: 1, release: 0 });
    });
  });

  describe('unknown outcomes (lost answers) never duplicate or lose money', () => {
    it('hold applied but answer lost → retry replays it: exactly one hold', async () => {
      ledger.inject('hold', 'drop_after', 1);
      const id = await create();
      await drain();
      expect(await status(id)).toMatchObject({ status: 'completed' });
      expect(ledger.effects).toEqual({ hold: 1, capture: 1, release: 0 });
      const keys = ledger.requests
        .filter((r) => r.route === 'hold')
        .map((r) => r.key);
      expect(new Set(keys).size).toBe(1); // same key on the retry
    });

    it('capture answer lost (timeout) → retried with the same key, release is NOT called', async () => {
      ledger.inject('capture', 'stall_after', 2);
      const id = await create();
      await drain();
      expect(await status(id)).toMatchObject({ status: 'completed' });
      expect(ledger.effects).toEqual({ hold: 1, capture: 1, release: 0 });
      expect(ledger.requests.some((r) => r.route === 'release')).toBe(false);
      const captures = ledger.requests.filter((r) => r.route === 'capture');
      expect(captures.length).toBeGreaterThanOrEqual(3);
      expect(new Set(captures.map((c) => c.key)).size).toBe(1);
      expect(new Set(captures.map((c) => JSON.stringify(c.body))).size).toBe(1);
    });

    it('capture keeps failing far beyond the attempt budget: still not failed, then completes', async () => {
      ledger.inject('capture', 'http500', 12);
      const id = await create();
      await drain(200);
      expect(await status(id)).toMatchObject({ status: 'completed' });
      expect(ledger.effects).toEqual({ hold: 1, capture: 1, release: 0 });
    });

    it('hold answers lost until the attempt budget is spent → hold released, FAILED retries_exhausted', async () => {
      ledger.inject('hold', 'drop_after', 50);
      const id = await create();
      for (let i = 0; i < 3; i++) {
        await t.sql.query(
          `UPDATE transfers SET next_attempt_at = now() WHERE id = $1`,
          [id],
        );
        await worker.tick();
        await sleep(20);
      }
      expect(ledger.effects.hold).toBe(1); // it DID happen, we never saw it
      await t.sql.query(
        `UPDATE transfers SET deadline_at = now() - interval '1 second' WHERE id = $1`,
        [id],
      );
      await drain();
      expect(await status(id)).toMatchObject({
        status: 'failed',
        failureReason: 'retries_exhausted',
      });
      expect(ledger.holds.get(id)?.status).toBe('released');
      expect(ledger.effects).toEqual({ hold: 1, capture: 0, release: 1 });
    });

    it('ledger down: transfer shows retry_pending, is not lost, completes after recovery', async () => {
      ledger.inject('resolve', 'http500', 1000);
      const id = await create();
      let seenPending = false;
      for (let i = 0; i < 12; i++) {
        await t.sql.query(
          `UPDATE transfers SET next_attempt_at = now() + interval '30 seconds'
            WHERE id = $1 AND attempts > 0`,
          [id],
        );
        await t.sql.query(
          `UPDATE transfers SET next_attempt_at = now() WHERE id = $1 AND attempts = 0`,
          [id],
        );
        await worker.tick();
        if ((await status(id)).status === 'retry_pending') seenPending = true;
        await sleep(30);
      }
      expect(seenPending).toBe(true);
      expect((await row(id)).state).toBe('RISK_CHECKED');
      ledger.clearFaults();
      await sleep(200); // breaker open period
      await drain();
      expect(await status(id)).toMatchObject({ status: 'completed' });
    });
  });

  describe('crash points: exactly one effect after a restart', () => {
    it.each(['HOLDING', 'CAPTURING'] as const)(
      'dies after the ledger effect but before persisting %s',
      async (state) => {
        const id = await create();
        // Advance to just before the step under test.
        const stop = state;
        await stepTo(id, stop);

        // The process dies right after ledger answers, before the write.
        const spy = jest
          .spyOn(repo, 'apply')
          .mockRejectedValueOnce(new Error('process crashed'));
        const before = await row(id);
        await expect(executor.runStep(before)).rejects.toThrow('crashed');
        spy.mockRestore();
        expect((await row(id)).state).toBe(stop); // nothing persisted
        expect(ledger.effects[state === 'HOLDING' ? 'hold' : 'capture']).toBe(
          1,
        );

        // "Restart": the lease expires and the saga resumes.
        await t.sql.query(
          `UPDATE transfers SET locked_until = now() - interval '1 second', next_attempt_at = now() WHERE id = $1`,
          [id],
        );
        await drain();
        expect(await status(id)).toMatchObject({ status: 'completed' });
        expect(ledger.effects).toEqual({ hold: 1, capture: 1, release: 0 });
      },
    );

    it('two workers holding the same stale row: one result wins, the other is dropped', async () => {
      const id = await create();
      const stale = await row(id);
      const [a, b] = await Promise.all([
        executor.runStep(stale),
        executor.runStep(stale),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
      expect((await row(id)).state).toBe('RISK_CHECKED');
      expect(
        (await events(id)).filter((e) => e === 'TransferStatusChanged'),
      ).toHaveLength(1);
      const steps = await t.sql.query(
        'SELECT 1 FROM transfer_steps WHERE transfer_id = $1',
        [id],
      );
      expect(steps).toHaveLength(1);
    });
  });

  describe('claiming', () => {
    it('parallel workers over many transfers: disjoint claims, one effect each', async () => {
      const ids = await Promise.all(Array.from({ length: 20 }, () => create()));
      for (let i = 0; i < 60; i++) {
        await Promise.all([worker.tick(), worker.tick(), worker.tick()]);
        const open = await t.sql.query(
          `SELECT 1 FROM transfers WHERE state NOT IN ${TERMINAL}`,
        );
        if (open.length === 0) break;
        await sleep(20);
      }
      const states = await t.sql.query(
        `SELECT state, count(*)::int AS n FROM transfers GROUP BY state`,
      );
      expect(states).toEqual([{ state: 'COMPLETED', n: 20 }]);
      expect(ledger.effects).toEqual({ hold: 20, capture: 20, release: 0 });
      expect(ids).toHaveLength(20);
    });

    it('a live lease is respected, an expired one is taken over', async () => {
      const id = await create();
      await t.sql.query(
        `UPDATE transfers SET locked_until = now() + interval '60 seconds' WHERE id = $1`,
        [id],
      );
      expect(await worker.tick()).toBe(0);
      await t.sql.query(
        `UPDATE transfers SET locked_until = now() - interval '1 second' WHERE id = $1`,
        [id],
      );
      expect(await worker.tick()).toBe(1);
    });

    it('terminal transfers are never claimed again', async () => {
      await create();
      await drain();
      expect(await worker.tick()).toBe(0);
      expect(ledger.effects).toEqual({ hold: 1, capture: 1, release: 0 });
    });
  });

  it('the ledger client authenticates as the transfer owner (act.sub)', async () => {
    await create();
    await drain();
    const token = ledger.requests[0].actor as string;
    const claims = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString(),
    );
    expect(claims.act).toEqual({ sub: ALICE });
    expect(claims.aud).toBe('ledger-internal');
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(60);
    expect(t.app.get(LedgerClient).breakerState).toBeDefined();
  });
});

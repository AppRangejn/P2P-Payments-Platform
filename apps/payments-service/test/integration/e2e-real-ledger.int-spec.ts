/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are untyped on purpose */
import { randomUUID } from 'crypto';
import { LedgerClient } from '../../src/ledger-client/ledger-client';
import { SagaExecutor } from '../../src/saga/saga-executor';
import { SagaTransfer } from '../../src/saga/transfer-repository';
import { TransferWorker } from '../../src/saga/transfer-worker';
import { TestApp, api, createTestApp } from './helpers';
import { LedgerUser, RealLedger } from './real-ledger';

/**
 * End to end (step 6g): the real payments HTTP stack and saga on its own
 * Postgres, talking to the REAL ledger-service (separate process, own
 * Postgres, event store, holds, idempotency). Nothing in the money path is
 * faked: tokens are issued by ledger, service tokens by payments, and the
 * assertions read balances and the reconciliation report from ledger.
 */
const TERMINAL = `('COMPLETED', 'FAILED')`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('transfers end to end (payments + real ledger-service)', () => {
  const ledger = new RealLedger();
  let t: TestApp;
  let worker: TransferWorker;
  let executor: SagaExecutor;

  beforeAll(async () => {
    await ledger.start();
    t = await createTestApp({
      keys: ledger.keys,
      saga: {
        ledgerUrl: ledger.url,
        env: {
          LEDGER_TIMEOUT_MS: '3000',
          LEDGER_BREAKER_THRESHOLD: '3',
          LEDGER_BREAKER_OPEN_MS: '200',
          SAGA_MAX_ATTEMPTS: '3',
          WORKER_LEASE_SECONDS: '10',
          WORKER_BATCH: '20',
        },
      },
    });
    worker = t.app.get(TransferWorker);
    executor = t.app.get(SagaExecutor);
  }, 120_000);
  afterAll(async () => {
    await t?.close();
    await ledger.stop();
  });
  beforeEach(async () => {
    await t.sql.query('TRUNCATE transfer_steps, transfers, outbox CASCADE');
  });

  const post = (
    user: LedgerUser,
    body: Record<string, unknown>,
    key: string = randomUUID(),
  ) =>
    api(t.baseUrl, 'POST', '/transfers', user.token, body, {
      'Idempotency-Key': key,
    });
  const create = async (
    user: LedgerUser,
    fromWalletId: string,
    to: LedgerUser,
    amount: string,
    currency = 'USD',
  ): Promise<string> => {
    const res = await post(user, {
      fromWalletId,
      toWalletIdentifier: to.email,
      amount,
      currency,
    });
    expect(res.status).toBe(202);
    return res.body.id;
  };
  const status = async (user: LedgerUser, id: string) =>
    (await api(t.baseUrl, 'GET', `/transfers/${id}`, user.token)).body;
  const row = async (id: string): Promise<SagaTransfer> =>
    (await t.sql.query('SELECT * FROM transfers WHERE id = $1', [id]))[0];

  /** Drives the worker (parallel claims, like several instances) to terminal. */
  async function drain(maxTicks = 100): Promise<void> {
    for (let i = 0; i < maxTicks; i++) {
      await t.sql.query(
        `UPDATE transfers SET next_attempt_at = now() WHERE state NOT IN ${TERMINAL}`,
      );
      await Promise.all([worker.tick(), worker.tick(), worker.tick()]);
      const open = await t.sql.query(
        `SELECT 1 FROM transfers WHERE state NOT IN ${TERMINAL}`,
      );
      if (open.length === 0) return;
      await sleep(30);
    }
    throw new Error('saga did not reach a terminal state');
  }

  /** Runs steps one at a time until `target`, then returns the lease. */
  async function stepTo(id: string, target: string): Promise<void> {
    for (let i = 0; i < 12; i++) {
      const current = await row(id);
      if (current.state === target) {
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

  /** The books must always balance, whatever the test did. */
  async function expectBooksConsistent(): Promise<void> {
    const report = await ledger.reconciliation();
    expect(report.consistent).toBe(true);
    expect(report.zeroSum.ok).toBe(true);
    expect(report.rebuild.ok).toBe(true);
  }

  describe('successful transfer', () => {
    it('same currency: sender debited, recipient credited, no hold left, books consistent', async () => {
      const alice = await ledger.register('alice');
      const bob = await ledger.register('bob');
      const aliceWallet = await ledger.wallet(alice, 'USD', '100');
      const bobWallet = await ledger.wallet(bob, 'USD');

      const id = await create(alice, aliceWallet, bob, '30.00');
      await drain();

      expect(await status(alice, id)).toMatchObject({
        status: 'completed',
        state: 'COMPLETED',
        failureReason: null,
      });
      expect(await ledger.balance(alice, aliceWallet)).toEqual({
        balance: '70.00',
        available: '70.00',
      });
      expect(await ledger.balance(bob, bobWallet)).toEqual({
        balance: '30.00',
        available: '30.00',
      });
      await expectBooksConsistent();
    });

    it('cross currency USD→EUR: ledger accepts the quote, recipient wallet is created and credited 27.60', async () => {
      const alice = await ledger.register('alice');
      const bob = await ledger.register('bob');
      const aliceWallet = await ledger.wallet(alice, 'USD', '100');
      // Bob has no EUR wallet: ledger creates it on first need (resolve).

      const res = await post(alice, {
        fromWalletId: aliceWallet,
        toWalletIdentifier: bob.email,
        amount: '30.00',
        currency: 'USD',
        toCurrency: 'EUR',
      });
      expect(res.status).toBe(202);
      await drain();

      // Static FX table in .env.example: USD/EUR = 0.92, so 30.00 -> 27.60.
      expect(await status(alice, res.body.id)).toMatchObject({
        state: 'COMPLETED',
        credit: { amount: '27.60', currency: 'EUR' },
      });
      const wallets = await api(ledger.url, 'GET', '/wallets', bob.token);
      const eur = wallets.body.find((w: any) => w.currency === 'EUR');
      expect(eur.balance).toBe('27.60');
      expect((await ledger.balance(alice, aliceWallet)).balance).toBe('70.00');
      await expectBooksConsistent();
    });
  });

  describe('authorization (invariant 8)', () => {
    it("someone else's fromWalletId: transfer FAILS, no money moves, victim untouched", async () => {
      const mallory = await ledger.register('mallory');
      const victim = await ledger.register('victim');
      const bob = await ledger.register('bob');
      const victimWallet = await ledger.wallet(victim, 'USD', '100');
      await ledger.wallet(bob, 'USD');

      const id = await create(mallory, victimWallet, bob, '40.00');
      await drain();

      const result = await status(mallory, id);
      expect(result.state).toBe('FAILED');
      // Ledger answers "not found" for an account the actor does not own, so
      // existence is not leaked and the saga reports it as unavailable.
      expect(result.failureReason).toBe('source_wallet_unavailable');
      expect(await ledger.balance(victim, victimWallet)).toEqual({
        balance: '100.00',
        available: '100.00',
      });
      // No hold was ever placed on the victim's account.
      const holds = await ledger.sql.query(
        'SELECT 1 FROM holds WHERE account_id = $1',
        [victimWallet],
      );
      expect(holds).toHaveLength(0);
      await expectBooksConsistent();
    });

    it('the status of a transfer is visible only to its owner', async () => {
      const alice = await ledger.register('alice');
      const bob = await ledger.register('bob');
      const aliceWallet = await ledger.wallet(alice, 'USD', '10');
      const id = await create(alice, aliceWallet, bob, '1.00');

      const res = await api(t.baseUrl, 'GET', `/transfers/${id}`, bob.token);
      expect([403, 404]).toContain(res.status);
      await drain();
    });
  });

  describe('failures and compensation', () => {
    it('insufficient funds: FAILED at the hold, nothing reserved or moved', async () => {
      const alice = await ledger.register('alice');
      const bob = await ledger.register('bob');
      const aliceWallet = await ledger.wallet(alice, 'USD', '10');
      await ledger.wallet(bob, 'USD');

      const id = await create(alice, aliceWallet, bob, '25.00');
      await drain();

      expect(await status(alice, id)).toMatchObject({ state: 'FAILED' });
      expect(await ledger.balance(alice, aliceWallet)).toEqual({
        balance: '10.00',
        available: '10.00',
      });
      await expectBooksConsistent();
    });

    it('deadline passes after the hold, before capture: hold is released in ledger (compensation)', async () => {
      const alice = await ledger.register('alice');
      const bob = await ledger.register('bob');
      const aliceWallet = await ledger.wallet(alice, 'USD', '100');
      await ledger.wallet(bob, 'USD');

      const id = await create(alice, aliceWallet, bob, '60.00');
      await stepTo(id, 'HELD');
      // Money is reserved in the real ledger right now.
      expect(await ledger.balance(alice, aliceWallet)).toEqual({
        balance: '100.00',
        available: '40.00',
      });

      await t.sql.query(
        `UPDATE transfers SET deadline_at = now() - interval '1 second' WHERE id = $1`,
        [id],
      );
      await drain();

      const result = await status(alice, id);
      expect(result.state).toBe('FAILED');
      expect(result.failureReason).toBe('deadline_exceeded');
      expect(await ledger.balance(alice, aliceWallet)).toEqual({
        balance: '100.00',
        available: '100.00',
      });
      const closed = await ledger.sql.query(
        `SELECT status FROM holds WHERE hold_id = $1`,
        [id],
      );
      expect(closed[0].status).toBe('released');
      await expectBooksConsistent();
    });

    it('ledger crashes between hold and capture: saga survives, one debit after restart', async () => {
      const alice = await ledger.register('alice');
      const bob = await ledger.register('bob');
      const aliceWallet = await ledger.wallet(alice, 'USD', '100');
      const bobWallet = await ledger.wallet(bob, 'USD');

      const id = await create(alice, aliceWallet, bob, '30.00');
      await stepTo(id, 'CAPTURING');
      await ledger.kill();

      // Ledger is down: the saga must not fail or lose the transfer.
      await t.sql.query(
        'UPDATE transfers SET next_attempt_at = now() WHERE id = $1',
        [id],
      );
      await worker.tick();
      const waiting = await row(id);
      expect(['COMPLETED', 'FAILED', 'COMPENSATING']).not.toContain(
        waiting.state,
      );

      await ledger.launch();
      await sleep(400); // let the breaker's open period pass
      await drain();

      expect((await status(alice, id)).state).toBe('COMPLETED');
      expect(await ledger.balance(alice, aliceWallet)).toEqual({
        balance: '70.00',
        available: '70.00',
      });
      expect((await ledger.balance(bob, bobWallet)).balance).toBe('30.00');
      await expectBooksConsistent();
    });
  });

  describe('lost capture answer', () => {
    it('capture committed in ledger but the answer was lost: saga replays the same key, COMPLETED, one debit', async () => {
      const alice = await ledger.register('alice');
      const bob = await ledger.register('bob');
      const aliceWallet = await ledger.wallet(alice, 'USD', '100');
      const bobWallet = await ledger.wallet(bob, 'USD');

      const id = await create(alice, aliceWallet, bob, '30.00');
      await stepTo(id, 'CAPTURING');
      // Do exactly what the saga's capture step does, but "lose" the answer:
      // same hold, same body, same idempotency key.
      const before = await row(id);
      const sent = await t.app
        .get(LedgerClient)
        .captureHold(
          id,
          { toAccountId: before.recipient_account_id as string },
          `transfer:${id}:capture`,
          { ownerId: before.owner_id, correlationId: before.correlation_id },
        );
      expect(sent.kind).toBe('ok');
      expect((await ledger.balance(alice, aliceWallet)).balance).toBe('70.00');

      // The saga still believes the capture is pending and sends it again.
      await drain();

      expect((await status(alice, id)).state).toBe('COMPLETED');
      expect(await ledger.balance(alice, aliceWallet)).toEqual({
        balance: '70.00',
        available: '70.00',
      });
      expect((await ledger.balance(bob, bobWallet)).balance).toBe('30.00');
      await expectBooksConsistent();
    });
  });

  describe('concurrency', () => {
    it('parallel requests with one Idempotency-Key: one transfer, one debit', async () => {
      const alice = await ledger.register('alice');
      const bob = await ledger.register('bob');
      const aliceWallet = await ledger.wallet(alice, 'USD', '100');
      await ledger.wallet(bob, 'USD');

      const key = randomUUID();
      const body = {
        fromWalletId: aliceWallet,
        toWalletIdentifier: bob.email,
        amount: '20.00',
        currency: 'USD',
      };
      const results = await Promise.all(
        Array.from({ length: 12 }, () => post(alice, body, key)),
      );
      expect(new Set(results.map((r) => r.status))).toEqual(new Set([202]));
      expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
      await drain();

      const rows = await t.sql.query('SELECT 1 FROM transfers');
      expect(rows).toHaveLength(1);
      expect((await ledger.balance(alice, aliceWallet)).balance).toBe('80.00');
      await expectBooksConsistent();
    });

    it('10 concurrent transfers of 30 from a wallet holding 100: exactly 3 succeed, no overdraft', async () => {
      const alice = await ledger.register('alice');
      const bob = await ledger.register('bob');
      const aliceWallet = await ledger.wallet(alice, 'USD', '100');
      const bobWallet = await ledger.wallet(bob, 'USD');

      const started = Date.now();
      const ids = await Promise.all(
        Array.from({ length: 10 }, () =>
          create(alice, aliceWallet, bob, '30.00'),
        ),
      );
      await drain();
      const elapsedMs = Date.now() - started;

      const states = await Promise.all(
        ids.map(async (id) => (await status(alice, id)).state),
      );
      const completed = states.filter((s) => s === 'COMPLETED').length;
      const failed = states.filter((s) => s === 'FAILED').length;
      // eslint-disable-next-line no-console
      console.log(
        `[e2e race] 10 x 30.00 vs 100.00: completed=${completed} failed=${failed} in ${elapsedMs} ms`,
      );
      expect(completed).toBe(3);
      expect(failed).toBe(7);
      expect(await ledger.balance(alice, aliceWallet)).toEqual({
        balance: '10.00',
        available: '10.00',
      });
      expect((await ledger.balance(bob, bobWallet)).balance).toBe('90.00');
      await expectBooksConsistent();
    });
  });

  describe('split bill (real ledger resolves participants and moves the money)', () => {
    it('two participants pay their shares: bill SETTLED, initiator credited exactly the total, books consistent', async () => {
      const alice = await ledger.register('alice');
      const bob = await ledger.register('bob');
      const carol = await ledger.register('carol');
      const aliceWallet = await ledger.wallet(alice, 'USD');
      const bobWallet = await ledger.wallet(bob, 'USD', '100');
      const carolWallet = await ledger.wallet(carol, 'USD', '100');

      await t.sql.query('TRUNCATE split_shares, split_bills CASCADE');
      const made = await api(
        t.baseUrl,
        'POST',
        '/split-bills',
        alice.token,
        {
          currency: 'USD',
          total: '90.01',
          participants: [{ email: bob.email }, { email: carol.email }],
        },
        { 'Idempotency-Key': randomUUID() },
      );
      expect(made.status).toBe(201);
      expect(made.body.shares.map((x: any) => x.amount)).toEqual([
        '45.01',
        '45.00',
      ]);

      const payOf = async (user: LedgerUser, wallet: string) => {
        const share = (
          await api(
            t.baseUrl,
            'GET',
            `/split-bills/${made.body.id}`,
            user.token,
          )
        ).body.shares[0];
        const res = await api(
          t.baseUrl,
          'POST',
          `/split-bills/${made.body.id}/shares/${share.id}/pay`,
          user.token,
          { fromWalletId: wallet },
          { 'Idempotency-Key': randomUUID() },
        );
        expect(res.status).toBe(202);
      };
      await payOf(bob, bobWallet);
      await drain();
      expect(
        (
          await api(
            t.baseUrl,
            'GET',
            `/split-bills/${made.body.id}`,
            alice.token,
          )
        ).body,
      ).toMatchObject({ status: 'PARTIALLY_PAID', paid: '45.01' });

      await payOf(carol, carolWallet);
      await drain();
      expect(
        (
          await api(
            t.baseUrl,
            'GET',
            `/split-bills/${made.body.id}`,
            alice.token,
          )
        ).body,
      ).toMatchObject({ status: 'SETTLED', paid: '90.01', paidCount: 2 });

      expect(await ledger.balance(alice, aliceWallet)).toEqual({
        balance: '90.01',
        available: '90.01',
      });
      expect(await ledger.balance(bob, bobWallet)).toEqual({
        balance: '54.99',
        available: '54.99',
      });
      expect(await ledger.balance(carol, carolWallet)).toEqual({
        balance: '55.00',
        available: '55.00',
      });
      await expectBooksConsistent();
    });
  });
});

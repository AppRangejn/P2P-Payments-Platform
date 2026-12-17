import { randomUUID } from 'crypto';
import { TransferWorker } from '../../src/saga/transfer-worker';
import { SplitReminderWorker } from '../../src/split/split-reminder.worker';
import { FakeLedger } from './fake-ledger';
import { TestApp, api, createTestApp } from './helpers';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const CAROL = '33333333-3333-4333-8333-333333333333';

describe('split bills: overdue reminders (real Postgres + fake ledger)', () => {
  const ledger = new FakeLedger();
  let t: TestApp;
  let reminders: SplitReminderWorker;
  let transfers: TransferWorker;
  let alice: string;
  let bob: string;

  beforeAll(async () => {
    await ledger.start();
    t = await createTestApp({
      saga: {
        ledgerUrl: ledger.url,
        env: { SPLIT_REMINDER_MAX: '2', SPLIT_REMINDER_INTERVAL_HOURS: '24' },
      },
    });
    reminders = t.app.get(SplitReminderWorker);
    transfers = t.app.get(TransferWorker);
    alice = t.tokenFor(ALICE, 'user', 'alice@x.io');
    bob = t.tokenFor(BOB, 'user', 'bob@x.io');
  });
  afterAll(async () => {
    await t.close();
    await ledger.stop();
  });
  beforeEach(async () => {
    await t.sql.query(
      'TRUNCATE transfer_steps, transfers, split_shares, split_bills, outbox CASCADE',
    );
    ledger.reset();
    ledger.addUser('alice@x.io', randomUUID(), ALICE);
    ledger.addUser('bob@x.io', randomUUID(), BOB);
    ledger.addUser('carol@x.io', randomUUID(), CAROL);
  });

  const makeBill = async (dueAt?: string) => {
    const res = await api(
      t.baseUrl,
      'POST',
      '/split-bills',
      alice,
      {
        currency: 'USD',
        total: '20.00',
        dueAt,
        participants: [{ email: 'bob@x.io' }, { email: 'carol@x.io' }],
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(res.status).toBe(201);
    return res.body as {
      id: string;
      shares: { id: string; participantEmail: string }[];
    };
  };
  /** Pretend time passed: the bill is due now. */
  const makeDue = async (billId: string) => {
    await t.sql.query(
      `UPDATE split_bills SET due_at = now() - interval '1 minute' WHERE id = $1`,
      [billId],
    );
    await t.sql.query(
      `UPDATE split_shares SET next_reminder_at = now() - interval '1 minute'
        WHERE bill_id = $1 AND status = 'UNPAID' AND reminders_sent = 0`,
      [billId],
    );
  };
  const overdue = async (): Promise<{ payload: Record<string, unknown> }[]> =>
    t.sql.query(
      `SELECT payload FROM outbox WHERE type = 'SplitShareOverdue' ORDER BY id`,
    );

  it('emits nothing before the due date or for a bill without one', async () => {
    await makeBill(new Date(Date.now() + 3_600_000).toISOString());
    await makeBill();
    expect(await reminders.tick()).toBe(0);
    expect(await overdue()).toHaveLength(0);
  });

  it('reminds each unpaid share once, then every interval, at most MAX times', async () => {
    const b = await makeBill(new Date(Date.now() + 3_600_000).toISOString());
    await makeDue(b.id);
    expect(await reminders.tick()).toBe(2);
    expect(await reminders.tick()).toBe(0); // not due again yet
    let events = await overdue();
    expect(events).toHaveLength(2);
    expect(events[0].payload).toMatchObject({
      billId: b.id,
      amount: '10.00',
      currency: 'USD',
      reminderNumber: 1,
      initiatorId: ALICE,
    });
    expect(JSON.stringify(events)).not.toContain('@');

    // next interval passes
    await t.sql.query(
      `UPDATE split_shares SET next_reminder_at = now() - interval '1 second' WHERE bill_id = $1`,
      [b.id],
    );
    expect(await reminders.tick()).toBe(2);
    expect((await overdue()).at(-1)?.payload.reminderNumber).toBe(2);
    // MAX reached: nothing is scheduled any more
    const left = await t.sql.query(
      `SELECT count(*)::int AS n FROM split_shares WHERE next_reminder_at IS NOT NULL AND reminders_sent >= 2`,
    );
    expect(left[0].n).toBe(0);

    // MAX = 2 reached: silence, and no further due time is scheduled
    await t.sql.query(
      `UPDATE split_shares SET next_reminder_at = now() - interval '1 second' WHERE bill_id = $1`,
      [b.id],
    );
    expect(await reminders.tick()).toBe(0);
    events = await overdue();
    expect(events).toHaveLength(4);
  });

  it('skips paid shares and shares with a live payment, reminds again after it fails', async () => {
    const b = await makeBill(new Date(Date.now() + 3_600_000).toISOString());
    const bobShare = b.shares.find((s) => s.participantEmail === 'bob@x.io');
    await makeDue(b.id);
    const pay = await api(
      t.baseUrl,
      'POST',
      `/split-bills/${b.id}/shares/${bobShare?.id}/pay`,
      bob,
      { fromWalletId: randomUUID() },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(pay.status).toBe(202);

    // bob's payment is in flight: only carol is reminded
    expect(await reminders.tick()).toBe(1);
    expect((await overdue())[0].payload.participantUserId).toBe(CAROL);

    // bob's payment fails -> he is still due and gets reminded
    ledger.reject.hold = 'INSUFFICIENT_FUNDS';
    for (let i = 0; i < 20; i++) {
      await t.sql.query(
        `UPDATE transfers SET next_attempt_at = now() WHERE state NOT IN ('COMPLETED','FAILED')`,
      );
      await transfers.tick();
    }
    expect((await t.sql.query(`SELECT state FROM transfers`))[0].state).toBe(
      'FAILED',
    );
    expect(await reminders.tick()).toBe(1);
    expect((await overdue()).at(-1)?.payload.participantUserId).toBe(BOB);

    // once paid, never reminded again
    ledger.reject = {};
    await api(
      t.baseUrl,
      'POST',
      `/split-bills/${b.id}/shares/${bobShare?.id}/pay`,
      bob,
      { fromWalletId: randomUUID() },
      { 'Idempotency-Key': randomUUID() },
    );
    for (let i = 0; i < 20; i++) {
      await t.sql.query(
        `UPDATE transfers SET next_attempt_at = now() WHERE state NOT IN ('COMPLETED','FAILED')`,
      );
      await transfers.tick();
    }
    await t.sql.query(
      `UPDATE split_shares SET next_reminder_at = now() - interval '1 second'`,
    );
    await reminders.tick();
    const paidReminders = (await overdue()).filter(
      (e) => e.payload.participantUserId === BOB,
    );
    expect(paidReminders).toHaveLength(1);
  });

  it('two workers running at once never duplicate a reminder', async () => {
    const b = await makeBill(new Date(Date.now() + 3_600_000).toISOString());
    await makeDue(b.id);
    const counts = await Promise.all([
      reminders.tick(),
      reminders.tick(),
      reminders.tick(),
    ]);
    expect(counts.reduce((a, c) => a + c, 0)).toBe(2);
    expect(await overdue()).toHaveLength(2);
  });
});

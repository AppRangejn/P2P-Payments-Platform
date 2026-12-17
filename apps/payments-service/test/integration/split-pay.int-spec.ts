import { randomUUID } from 'crypto';
import { TransferWorker } from '../../src/saga/transfer-worker';
import { settleShare } from '../../src/split/split-settlement';
import { FakeLedger } from './fake-ledger';
import { TestApp, api, createTestApp } from './helpers';

/**
 * Split Bill payments end to end: real HTTP, real Postgres, real saga worker,
 * fake (idempotent) ledger. Invariant under test: a share is PAID if and only
 * if exactly one COMPLETED transfer exists for it, and the bill status is
 * the aggregate of its shares.
 */
const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const CAROL = '33333333-3333-4333-8333-333333333333';
const DAVE = '44444444-4444-4444-8444-444444444444';

const TERMINAL = `('COMPLETED', 'FAILED')`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('split bills: paying shares (real Postgres + fake ledger)', () => {
  const ledger = new FakeLedger();
  let t: TestApp;
  let worker: TransferWorker;
  let tokens: Record<string, string>;

  beforeAll(async () => {
    await ledger.start();
    t = await createTestApp({
      saga: { ledgerUrl: ledger.url, env: { LEDGER_TIMEOUT_MS: '400' } },
    });
    worker = t.app.get(TransferWorker);
    tokens = {
      alice: t.tokenFor(ALICE, 'user', 'alice@x.io'),
      bob: t.tokenFor(BOB, 'user', 'bob@x.io'),
      carol: t.tokenFor(CAROL, 'user', 'carol@x.io'),
      dave: t.tokenFor(DAVE, 'user', 'dave@x.io'),
    };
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
    ledger.addUser('dave@x.io', randomUUID(), DAVE);
  });

  interface Share {
    id: string;
    participantEmail: string;
    status: string;
    transferId: string | null;
  }
  const makeBill = async (
    over: Record<string, unknown> = {},
    participants = ['bob@x.io', 'carol@x.io', 'dave@x.io'],
  ) => {
    const res = await api(
      t.baseUrl,
      'POST',
      '/split-bills',
      tokens.alice,
      {
        currency: 'USD',
        total: '100.00',
        participants: participants.map((email) => ({ email })),
        ...over,
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(res.status).toBe(201);
    return res.body as { id: string; shares: Share[] };
  };
  const shareOf = (bill: { shares: Share[] }, email: string) =>
    bill.shares.find((s) => s.participantEmail === email) as Share;
  const pay = (
    who: string,
    billId: string,
    shareId: string,
    key: string = randomUUID(),
    wallet: string = randomUUID(),
  ) =>
    api(
      t.baseUrl,
      'POST',
      `/split-bills/${billId}/shares/${shareId}/pay`,
      tokens[who],
      { fromWalletId: wallet },
      { 'Idempotency-Key': key },
    );
  const bill = async (id: string) =>
    (await api(t.baseUrl, 'GET', `/split-bills/${id}`, tokens.alice)).body;
  const count = async (sql: string): Promise<number> =>
    Number((await t.sql.query(sql))[0].n);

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

  /** The invariant, checked in SQL after every scenario. */
  async function expectInvariant(): Promise<void> {
    const bad = await t.sql.query(`
      SELECT s.id FROM split_shares s
       WHERE (s.status = 'PAID') <> (
         SELECT count(*) = 1 FROM transfers t
          WHERE t.split_share_id = s.id AND t.state = 'COMPLETED'
            AND t.amount_minor = s.amount_minor)`);
    expect(bad).toEqual([]);
    const open = await t.sql.query(`
      SELECT split_share_id FROM transfers
       WHERE split_share_id IS NOT NULL AND state <> 'FAILED'
       GROUP BY split_share_id HAVING count(*) > 1`);
    expect(open).toEqual([]);
  }

  it('pays share by share: PENDING -> PARTIALLY_PAID -> SETTLED, money goes to the initiator', async () => {
    const b = await makeBill();
    const bobShare = shareOf(b, 'bob@x.io');

    const res = await pay('bob', b.id, bobShare.id);
    expect(res.status).toBe(202);
    expect(res.headers.get('location')).toBe(`/transfers/${res.body.id}`);
    expect(res.body).toMatchObject({
      amount: '33.34',
      currency: 'USD',
      toWalletIdentifier: 'alice@x.io',
    });
    await drain();
    let now = await bill(b.id);
    expect(now).toMatchObject({
      status: 'PARTIALLY_PAID',
      paid: '33.34',
      paidCount: 1,
    });
    expect(shareOf(now, 'bob@x.io')).toMatchObject({
      status: 'PAID',
      transferId: res.body.id,
    });

    // the other two complete at the same moment: the bill lock must keep the
    // aggregate right (both must not read "1 paid" and stop at PARTIALLY_PAID)
    await Promise.all([
      pay('carol', b.id, shareOf(b, 'carol@x.io').id),
      pay('dave', b.id, shareOf(b, 'dave@x.io').id),
    ]);
    await drain();
    now = await bill(b.id);
    expect(now).toMatchObject({
      status: 'SETTLED',
      paid: '100.00',
      paidCount: 3,
    });
    const types = (
      await t.sql.query(
        `SELECT type FROM outbox WHERE message_key = $1 ORDER BY id`,
        [b.id],
      )
    ).map((r: { type: string }) => r.type);
    expect(types.filter((x: string) => x === 'SplitSharePaid')).toHaveLength(3);
    expect(types.filter((x: string) => x === 'SplitBillSettled')).toHaveLength(
      1,
    );
    expect(ledger.effects.capture).toBe(3);
    await expectInvariant();
  });

  it('parallel payments of one share with different keys charge once', async () => {
    const b = await makeBill();
    const share = shareOf(b, 'bob@x.io');
    const results = await Promise.all(
      Array.from({ length: 6 }, () => pay('bob', b.id, share.id)),
    );
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);
    await drain();
    expect(ledger.effects.hold).toBe(1);
    expect(ledger.effects.capture).toBe(1);
    expect(await count(`SELECT count(*)::int AS n FROM transfers`)).toBe(1);
    await expectInvariant();
  });

  // Review finding (ultrareview): pay() held the share lock and then waited for
  // the transfer row that the saga's COMPLETED transaction had already updated,
  // while that transaction waited for the share lock: a lock cycle (40P01).
  it('paying while the saga completes the same transfer never deadlocks', async () => {
    const b = await makeBill({ total: '10.00' }, ['bob@x.io']);
    const share = b.shares[0];
    const wallet = randomUUID();
    const first = await pay('bob', b.id, share.id, 'k-race', wallet);
    expect(first.status).toBe(202);

    // The saga's COMPLETED transaction, held open between its two steps:
    // the transfer row is updated, the share is not yet settled.
    const saga = t.sql.createQueryRunner();
    await saga.connect();
    await saga.startTransaction();
    await saga.query(
      `UPDATE transfers SET state = 'COMPLETED', version = version + 1 WHERE id = $1`,
      [first.body.id],
    );
    const racing = [
      pay('bob', b.id, share.id, 'k-race', wallet), // a retry of the same key
      pay('bob', b.id, share.id), // a second tab with a new key
    ];
    await sleep(300); // let both requests reach their locks
    try {
      await settleShare(saga, share.id, {});
      await saga.commitTransaction();
    } catch (e) {
      await saga.rollbackTransaction();
      throw e;
    } finally {
      await saga.release();
    }
    const [retry, other] = await Promise.all(racing);
    expect(retry.status).toBe(202);
    expect(retry.body.id).toBe(first.body.id);
    expect(other.status).toBe(409);
    expect(await count(`SELECT count(*)::int AS n FROM transfers`)).toBe(1);
    await expectInvariant();
  });

  it('replays the same key (also after the share is paid) without a second transfer', async () => {
    const b = await makeBill();
    const share = shareOf(b, 'bob@x.io');
    const wallet = randomUUID();
    const first = await pay('bob', b.id, share.id, 'k-pay', wallet);
    const again = await pay('bob', b.id, share.id, 'k-pay', wallet);
    expect(again.status).toBe(202);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(again.body.id).toBe(first.body.id);
    await drain();
    const afterPaid = await pay('bob', b.id, share.id, 'k-pay', wallet);
    expect(afterPaid.status).toBe(202);
    expect(afterPaid.body.id).toBe(first.body.id);
    // a NEW key on a paid share is a conflict, not a second charge
    expect((await pay('bob', b.id, share.id)).status).toBe(409);
    expect(await count(`SELECT count(*)::int AS n FROM transfers`)).toBe(1);
    await expectInvariant();
  });

  it('one key cannot be replayed for a different share of the same payer', async () => {
    const one = await makeBill({ total: '10.00' }, ['bob@x.io']);
    const two = await makeBill({ total: '10.00' }, ['bob@x.io']);
    const wallet = randomUUID();
    expect(
      (await pay('bob', one.id, one.shares[0].id, 'k-same', wallet)).status,
    ).toBe(202);
    const res = await pay('bob', two.id, two.shares[0].id, 'k-same', wallet);
    expect(res.status).toBe(422);
    expect(await count(`SELECT count(*)::int AS n FROM transfers`)).toBe(1);
  });

  it('only the participant can pay their share; others get the same 404', async () => {
    const b = await makeBill();
    const bobShare = shareOf(b, 'bob@x.io');
    expect((await pay('carol', b.id, bobShare.id)).status).toBe(404);
    expect((await pay('alice', b.id, bobShare.id)).status).toBe(404);
    expect((await pay('bob', randomUUID(), bobShare.id)).status).toBe(404);
    expect((await pay('bob', b.id, randomUUID())).status).toBe(404);
    const noKey = await api(
      t.baseUrl,
      'POST',
      `/split-bills/${b.id}/shares/${bobShare.id}/pay`,
      tokens.bob,
      { fromWalletId: randomUUID() },
    );
    expect(noKey.status).toBe(400);
    const anon = await api(
      t.baseUrl,
      'POST',
      `/split-bills/${b.id}/shares/${bobShare.id}/pay`,
      undefined,
      { fromWalletId: randomUUID() },
      { 'Idempotency-Key': 'k' },
    );
    expect(anon.status).toBe(401);
    expect(await count(`SELECT count(*)::int AS n FROM transfers`)).toBe(0);
  });

  it('a failed payment leaves the share unpaid and it can be paid again', async () => {
    const b = await makeBill({ total: '10.00' }, ['bob@x.io']);
    const share = b.shares[0];
    ledger.reject.hold = 'INSUFFICIENT_FUNDS';
    const first = await pay('bob', b.id, share.id);
    expect(first.status).toBe(202);
    await drain();
    expect(
      (await api(t.baseUrl, 'GET', `/transfers/${first.body.id}`, tokens.bob))
        .body.state,
    ).toBe('FAILED');
    let now = await bill(b.id);
    expect(now.status).toBe('PENDING');
    expect(shareOf(now, 'bob@x.io')).toMatchObject({
      status: 'UNPAID',
      transferId: null,
    });

    ledger.reject = {};
    const second = await pay('bob', b.id, share.id);
    expect(second.status).toBe(202);
    expect(second.body.id).not.toBe(first.body.id);
    await drain();
    now = await bill(b.id);
    expect(now.status).toBe('SETTLED');
    await expectInvariant();
  });

  it('custom shares settle to exactly the total', async () => {
    const res = await api(
      t.baseUrl,
      'POST',
      '/split-bills',
      tokens.alice,
      {
        currency: 'USD',
        participants: [
          { email: 'bob@x.io', amount: '60.01' },
          { email: 'carol@x.io', amount: '39.99' },
        ],
      },
      { 'Idempotency-Key': randomUUID() },
    );
    expect(res.body.total).toBe('100.00');
    for (const [who, email] of [
      ['bob', 'bob@x.io'],
      ['carol', 'carol@x.io'],
    ]) {
      await pay(who, res.body.id, shareOf(res.body, email).id);
    }
    await drain();
    expect(await bill(res.body.id)).toMatchObject({
      status: 'SETTLED',
      paid: '100.00',
    });
    await expectInvariant();
  });
});

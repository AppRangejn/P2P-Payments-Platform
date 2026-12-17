import { randomUUID } from 'crypto';
import { FakeLedger } from './fake-ledger';
import { TestApp, api, createTestApp } from './helpers';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const CAROL = '33333333-3333-4333-8333-333333333333';
const DAVE = '44444444-4444-4444-8444-444444444444';

describe('split bills: create, read, list (real Postgres, fake ledger)', () => {
  const ledger = new FakeLedger();
  let t: TestApp;
  let alice: string;
  let bob: string;
  let carol: string;
  let dave: string;

  beforeAll(async () => {
    await ledger.start();
    ledger.addUser('bob@x.io', randomUUID(), BOB);
    ledger.addUser('carol@x.io', randomUUID(), CAROL);
    ledger.addUser('dave@x.io', randomUUID(), DAVE);
    ledger.addUser('alice@x.io', randomUUID(), ALICE);
    t = await createTestApp({ saga: { ledgerUrl: ledger.url } });
    alice = t.tokenFor(ALICE, 'user', 'alice@x.io');
    bob = t.tokenFor(BOB, 'user', 'bob@x.io');
    carol = t.tokenFor(CAROL, 'user', 'carol@x.io');
    dave = t.tokenFor(DAVE, 'user', 'dave@x.io');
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
  });

  const body = (over: Record<string, unknown> = {}) => ({
    currency: 'USD',
    total: '100.00',
    participants: [
      { email: 'bob@x.io' },
      { email: 'carol@x.io' },
      { email: 'dave@x.io' },
    ],
    ...over,
  });
  const create = (token: string | undefined, b: unknown, key?: string) =>
    api(
      t.baseUrl,
      'POST',
      '/split-bills',
      token,
      b,
      key ? { 'Idempotency-Key': key } : {},
    );
  const count = async (table: string): Promise<number> =>
    Number((await t.sql.query(`SELECT count(*)::int AS n FROM ${table}`))[0].n);

  it('creates an equal split: 33.34 + 33.33 + 33.33, PENDING, one event', async () => {
    const res = await create(alice, body(), 'k-1');
    expect(res.status).toBe(201);
    expect(res.headers.get('location')).toBe(`/split-bills/${res.body.id}`);
    expect(res.body).toMatchObject({
      role: 'initiator',
      total: '100.00',
      paid: '0.00',
      status: 'PENDING',
      participantCount: 3,
      paidCount: 0,
    });
    expect(res.body.shares.map((s: { amount: string }) => s.amount)).toEqual([
      '33.34',
      '33.33',
      '33.33',
    ]);
    const events = await t.sql.query(`SELECT type, payload FROM outbox`);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('SplitBillCreated');
    // ids and amounts only: no emails on the bus
    expect(JSON.stringify(events[0].payload)).not.toContain('@');
  });

  it('replays the same key without a second bill, event or ledger call', async () => {
    const first = await create(alice, body(), 'k-replay');
    const calls = ledger.requests.length;
    const again = await create(alice, body(), 'k-replay');
    expect(again.status).toBe(200);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(again.body.id).toBe(first.body.id);
    expect(await count('split_bills')).toBe(1);
    expect(await count('split_shares')).toBe(3);
    expect(await count('outbox')).toBe(1);
    expect(ledger.requests.length).toBe(calls);
  });

  it('a retry after dueAt has passed still replays the stored bill', async () => {
    const dueAt = new Date(Date.now() + 1500).toISOString();
    const first = await create(alice, body({ dueAt }), 'k-late');
    expect(first.status).toBe(201);
    await new Promise((r) => setTimeout(r, 1700));
    // the same request, but its dueAt is now in the past: still a replay
    const again = await create(alice, body({ dueAt }), 'k-late');
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(first.body.id);
    // a NEW bill with a past dueAt is refused
    expect((await create(alice, body({ dueAt }), 'k-late-2')).status).toBe(422);
  });

  it('an impossible cursor date is 400, and a bad participant gives no position hint', async () => {
    const bad = await api(
      t.baseUrl,
      'GET',
      `/split-bills?cursor=${encodeURIComponent('2024-02-30T00:00:00.000000Z|' + randomUUID())}`,
      bob,
    );
    expect(bad.status).toBe(400);
    const ghost = await create(
      alice,
      body({ participants: [{ email: 'bob@x.io' }, { email: 'ghost@x.io' }] }),
      'k-ghost',
    );
    expect(ghost.status).toBe(422);
    expect(JSON.stringify(ghost.body)).not.toMatch(/participant \d/);
  });

  it('parallel duplicates create exactly one bill', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => create(alice, body(), 'k-par')),
    );
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await count('split_bills')).toBe(1);
    expect(await count('split_shares')).toBe(3);
    expect(await count('outbox')).toBe(1);
  });

  it('same key with another body is 422', async () => {
    await create(alice, body(), 'k-diff');
    const res = await create(alice, body({ total: '99.00' }), 'k-diff');
    expect(res.status).toBe(422);
    expect(await count('split_bills')).toBe(1);
  });

  it('requires the key, a token with an email, and validates the body', async () => {
    expect((await create(alice, body())).status).toBe(400);
    expect((await create(undefined, body(), 'k')).status).toBe(401);
    const noEmail = t.tokenFor(ALICE);
    expect((await create(noEmail, body(), 'k')).status).toBe(401);
    expect((await create(alice, body({ owner: ALICE }), 'k')).status).toBe(400);
    expect((await create(alice, body({ total: '1.001' }), 'k')).status).toBe(
      400,
    );
    expect((await create(alice, body({ participants: [] }), 'k')).status).toBe(
      400,
    );
  });

  it('refuses rule violations with 422 and writes nothing', async () => {
    const cases = [
      body({ participants: [{ email: 'alice@x.io' }] }), // initiator
      body({ participants: [{ email: 'bob@x.io' }, { email: 'BOB@x.io' }] }),
      body({ total: undefined }),
      body({
        total: '10.00',
        participants: [{ email: 'bob@x.io', amount: '5.00' }],
      }),
      body({ dueAt: '2020-01-01T00:00:00Z' }),
      body({ participants: [{ email: 'ghost@x.io' }] }), // unknown user
    ];
    for (const [i, c] of cases.entries()) {
      const res = await create(alice, c, `k-bad-${i}`);
      expect([422]).toContain(res.status);
    }
    expect(await count('split_bills')).toBe(0);
    expect(await count('outbox')).toBe(0);
  });

  it('is 503 (and writes nothing) while ledger is unreachable', async () => {
    ledger.inject('resolve', 'http500', 3);
    const res = await create(alice, body(), 'k-down');
    expect(res.status).toBe(503);
    expect(await count('split_bills')).toBe(0);
    ledger.clearFaults();
    expect((await create(alice, body(), 'k-down')).status).toBe(201);
  });

  it('shows a participant only their own share; strangers get 404', async () => {
    const made = await create(alice, body(), 'k-vis');
    const id = made.body.id;
    const asBob = await api(t.baseUrl, 'GET', `/split-bills/${id}`, bob);
    expect(asBob.status).toBe(200);
    expect(asBob.body.role).toBe('participant');
    expect(asBob.body.participantCount).toBe(3);
    expect(asBob.body.shares).toHaveLength(1);
    expect(asBob.body.shares[0].participantEmail).toBe('bob@x.io');
    const stranger = t.tokenFor(randomUUID(), 'user', 'eve@x.io');
    expect(
      (await api(t.baseUrl, 'GET', `/split-bills/${id}`, stranger)).status,
    ).toBe(404);
    expect(
      (await api(t.baseUrl, 'GET', `/split-bills/${randomUUID()}`, bob)).status,
    ).toBe(404);
    expect(
      (await api(t.baseUrl, 'GET', `/split-bills/${id}`, undefined)).status,
    ).toBe(401);
  });

  it('lists my bills by role with keyset paging', async () => {
    for (let i = 0; i < 3; i++) {
      await create(alice, body({ total: `${10 + i}.00` }), `k-list-${i}`);
    }
    await create(carol, body({ participants: [{ email: 'bob@x.io' }] }), 'k-c');
    const page1 = await api(
      t.baseUrl,
      'GET',
      '/split-bills?role=initiator&limit=2',
      alice,
    );
    expect(page1.body.items).toHaveLength(2);
    expect(page1.body.nextCursor).not.toBeNull();
    const page2 = await api(
      t.baseUrl,
      'GET',
      `/split-bills?role=initiator&limit=2&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
      alice,
    );
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.nextCursor).toBeNull();
    const ids = [...page1.body.items, ...page2.body.items].map(
      (b: { id: string }) => b.id,
    );
    expect(new Set(ids).size).toBe(3);

    const asBob = await api(
      t.baseUrl,
      'GET',
      '/split-bills?role=participant',
      bob,
    );
    expect(asBob.body.items).toHaveLength(4);
    expect(
      (await api(t.baseUrl, 'GET', '/split-bills?role=x', bob)).status,
    ).toBe(400);
    expect(
      (await api(t.baseUrl, 'GET', '/split-bills?cursor=bad', bob)).status,
    ).toBe(400);
    // Dave is a participant of alice's 3 bills only
    const asDave = await api(t.baseUrl, 'GET', '/split-bills', dave);
    expect(asDave.body.items).toHaveLength(3);
  });
});

import { randomUUID } from 'crypto';
import { ActivityRepository } from '../../src/activity/activity.repository';
import { TestApp, createTestApp, get } from './helpers';
import { USER_A, USER_B } from '../support/tokens';

/** REST feed on a real Postgres: ownership, filters, cursors, validation. */
describe('GET /activity (integration)', () => {
  let t: TestApp;
  const ids: Record<string, string[]> = { [USER_A]: [], [USER_B]: [] };

  beforeAll(async () => {
    t = await createTestApp();
    const repo = t.app.get(ActivityRepository);
    // A: created, completed, failed, completed ... (7 rows); B: one row.
    const types = [
      'transfer.created',
      'transfer.completed',
      'transfer.failed',
      'transfer.completed',
      'transfer.created',
      'transfer.completed',
      'transfer.failed',
    ] as const;
    for (const type of types) {
      const eventId = randomUUID();
      const res = await repo.applyEvent(
        'topic',
        {
          eventId,
          type: 'x',
          schemaVersion: 1,
          aggregateId: 'a',
          occurredAt: new Date().toISOString(),
          payload: {},
        },
        [
          {
            userId: USER_A,
            type,
            transferId: randomUUID(),
            payload: { amount: '1.00', currency: 'USD' },
          },
        ],
      );
      if (!res.duplicate) ids[USER_A].push(res.items[0].item.id);
    }
    const res = await repo.applyEvent(
      'topic',
      {
        eventId: randomUUID(),
        type: 'x',
        schemaVersion: 1,
        aggregateId: 'b',
        occurredAt: new Date().toISOString(),
        payload: {},
      },
      [
        {
          userId: USER_B,
          type: 'transfer.received',
          transferId: randomUUID(),
          payload: { amount: '5.00', currency: 'EUR' },
        },
      ],
    );
    if (!res.duplicate) ids[USER_B].push(res.items[0].item.id);
  }, 60000);
  afterAll(async () => {
    await t?.close();
  });

  const feed = (token: string, query = '') =>
    get(t.baseUrl, `/activity${query}`, token);

  it('requires a valid access token', async () => {
    expect((await get(t.baseUrl, '/activity')).status).toBe(401);
    expect((await get(t.baseUrl, '/activity', 'garbage')).status).toBe(401);
    const forged = t.issuer.sign({ sub: USER_A }, { issuer: 'evil' });
    expect((await get(t.baseUrl, '/activity', forged)).status).toBe(401);
  });

  it("returns only the caller's rows, newest first (no way to name another user)", async () => {
    const a = await feed(t.tokenFor(USER_A));
    expect(a.status).toBe(200);
    expect(a.body.items.map((i: { id: string }) => i.id)).toEqual(
      [...ids[USER_A]].reverse(),
    );
    const b = await feed(t.tokenFor(USER_B));
    expect(b.body.items.map((i: { id: string }) => i.id)).toEqual(ids[USER_B]);
    // A user-id parameter is not part of the API: it is rejected, not honoured.
    const probe = await feed(t.tokenFor(USER_B), `?userId=${USER_A}`);
    expect(probe.body.items.map((i: { id: string }) => i.id)).toEqual(
      ids[USER_B],
    );
  });

  it('filters by type', async () => {
    const r = await feed(t.tokenFor(USER_A), '?type=transfer.completed');
    expect(r.body.items).toHaveLength(3);
    expect(
      r.body.items.every(
        (i: { type: string }) => i.type === 'transfer.completed',
      ),
    ).toBe(true);
    expect(
      (await feed(t.tokenFor(USER_B), '?type=transfer.completed')).body.items,
    ).toEqual([]);
  });

  it('pages backwards with before/nextBefore until the end', async () => {
    const seen: string[] = [];
    let q = '?limit=3';
    for (let i = 0; i < 5; i++) {
      const r = await feed(t.tokenFor(USER_A), q);
      seen.push(...r.body.items.map((x: { id: string }) => x.id));
      if (!r.body.nextBefore) break;
      q = `?limit=3&before=${r.body.nextBefore}`;
    }
    expect(seen).toEqual([...ids[USER_A]].reverse());
  });

  it('catch-up with after returns the newer rows oldest first, with hasMore', async () => {
    const r = await feed(
      t.tokenFor(USER_A),
      `?after=${ids[USER_A][2]}&limit=2`,
    );
    expect(r.body.items.map((i: { id: string }) => i.id)).toEqual(
      ids[USER_A].slice(3, 5),
    );
    expect(r.body.hasMore).toBe(true);
    const rest = await feed(t.tokenFor(USER_A), `?after=${ids[USER_A][5]}`);
    expect(rest.body).toMatchObject({ hasMore: false });
    expect(rest.body.items).toHaveLength(1);
  });

  it('rejects malformed parameters with 400', async () => {
    for (const q of [
      '?type=nope',
      '?before=abc',
      '?after=1;DROP',
      '?before=1&after=2',
      '?limit=0',
      '?limit=-3',
      '?limit=abc',
    ]) {
      expect((await feed(t.tokenFor(USER_A), q)).status).toBe(400);
    }
  });
});

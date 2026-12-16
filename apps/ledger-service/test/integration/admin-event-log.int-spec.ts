import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { SERVICE_TOKEN } from '../../src/auth/token-keys';
import {
  adminToken,
  api,
  createTestApp,
  createWallet,
  registerUser,
  TestApp,
} from './helpers';

/**
 * Admin wallet event log (spec §4.2 Admin): admin-only, chronological,
 * keyset-paged, never a 500 because of one unreadable event.
 */
describe('Admin wallet event log (integration)', () => {
  let t: TestApp;
  let ds: DataSource;
  let admin: string;
  const jwt = new JwtService();

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.app.get(DataSource);
    admin = await adminToken(t.baseUrl, ds);
  });
  afterAll(async () => {
    await t?.app.close();
  });

  const log = (walletId: string, query = '', token = admin) =>
    api(
      t.baseUrl,
      'GET',
      `/admin/v1/wallets/${walletId}/events${query}`,
      token,
    );

  function serviceToken(userId: string): string {
    const iat = Math.floor(Date.now() / 1000);
    return jwt.sign(
      { act: { sub: userId }, iat, exp: iat + 60, jti: randomUUID() },
      {
        privateKey: t.keys.service.privateKey,
        algorithm: 'ES256',
        keyid: t.keys.service.kid,
        issuer: SERVICE_TOKEN.issuer,
        audience: SERVICE_TOKEN.audience,
        subject: SERVICE_TOKEN.subject,
      },
    );
  }

  /** A wallet with a known history: open, deposit, withdraw, hold, capture. */
  async function walletWithHistory() {
    const token = await registerUser(t.baseUrl);
    const userId = jwt.decode<{ sub: string }>(token).sub;
    const walletId = await createWallet(t.baseUrl, token, 100);
    await api(t.baseUrl, 'POST', `/wallets/${walletId}/withdraw`, token, {
      amount: '7.25',
    });
    const other = await createWallet(t.baseUrl, await registerUser(t.baseUrl));
    const holdId = randomUUID();
    const key = () => ({ 'Idempotency-Key': randomUUID() });
    const as = serviceToken(userId);
    await api(
      t.baseUrl,
      'POST',
      '/internal/v1/holds',
      as,
      {
        holdId,
        accountId: walletId,
        amount: '30.00',
        currency: 'USD',
        expiresInSeconds: 600,
        reference: `transfer:${holdId}`,
      },
      key(),
    );
    const capture = await api(
      t.baseUrl,
      'POST',
      `/internal/v1/holds/${holdId}/capture`,
      as,
      { toAccountId: other },
      key(),
    );
    expect(capture.status).toBe(200);
    return { token, walletId, other };
  }

  describe('access control', () => {
    it('rejects a missing token (401)', async () => {
      const res = await api(
        t.baseUrl,
        'GET',
        `/admin/v1/wallets/${randomUUID()}/events`,
      );
      expect(res.status).toBe(401);
    });

    it('rejects a regular user, even for their own wallet (403)', async () => {
      const { token, walletId } = await walletWithHistory();
      expect((await log(walletId, '', token)).status).toBe(403);
    });
  });

  describe('log content', () => {
    it('lists the stream oldest first with versions, positions and audit metadata', async () => {
      const { walletId } = await walletWithHistory();
      const res = await log(walletId);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        accountId: walletId,
        kind: 'user',
        currency: 'USD',
        nextAfter: null,
      });
      const events = res.body.events;
      expect(events.map((e: { type: string }) => e.type)).toEqual([
        'AccountOpened',
        'MoneyDeposited',
        'MoneyWithdrawn',
        'HoldPlaced',
        'HoldCaptured',
      ]);
      expect(
        events.map((e: { streamVersion: number }) => e.streamVersion),
      ).toEqual([1, 2, 3, 4, 5]);
      const positions = events.map((e: { globalPosition: string }) =>
        BigInt(e.globalPosition),
      );
      expect(positions).toEqual(
        [...positions].sort((a, b) => (a < b ? -1 : 1)),
      );
      expect(new Set(positions).size).toBe(5);
      expect(events[1].payload).toMatchObject({ amountMinor: '10000' });
      expect(events[2].payload).toMatchObject({ amountMinor: '725' });
      expect(events[1].metadata).toMatchObject({ actor: { type: 'user' } });
      expect(events[3].metadata).toMatchObject({ actor: { type: 'service' } });
      expect(events[0]).toMatchObject({ storedSchemaVersion: 1 });
      expect(events[0].upcastError).toBeUndefined();
    });

    it('shows only the events of the requested wallet', async () => {
      const { walletId, other } = await walletWithHistory();
      const mine = (await log(walletId)).body.events;
      const theirs = (await log(other)).body.events;
      const ids = new Set(mine.map((e: { eventId: string }) => e.eventId));
      expect(theirs.some((e: { eventId: string }) => ids.has(e.eventId))).toBe(
        false,
      );
      expect(mine[0].payload.accountId).toBe(walletId);
      expect(theirs[0].payload.accountId).toBe(other);
    });
  });

  describe('paging', () => {
    it('walks the whole stream page by page without gaps or duplicates', async () => {
      const { walletId } = await walletWithHistory();
      const full = (await log(walletId)).body.events;
      const seen: number[] = [];
      let after: number | null = 0;
      let pages = 0;
      while (after !== null) {
        const res = await log(walletId, `?after=${after}&limit=2`);
        expect(res.status).toBe(200);
        expect(res.body.events.length).toBeLessThanOrEqual(2);
        seen.push(
          ...res.body.events.map(
            (e: { streamVersion: number }) => e.streamVersion,
          ),
        );
        after = res.body.nextAfter;
        pages++;
      }
      expect(seen).toEqual(
        full.map((e: { streamVersion: number }) => e.streamVersion),
      );
      expect(pages).toBe(3);
    });

    it('returns an empty last page past the end', async () => {
      const { walletId } = await walletWithHistory();
      const res = await log(walletId, '?after=5');
      expect(res.body).toMatchObject({ events: [], nextAfter: null });
    });

    it('does not announce another page when the limit equals what is left', async () => {
      const { walletId } = await walletWithHistory();
      const res = await log(walletId, '?after=2&limit=3');
      expect(res.body.events).toHaveLength(3);
      expect(res.body.nextAfter).toBeNull();
    });
  });

  describe('validation', () => {
    it('answers 404 for an unknown wallet', async () => {
      expect((await log(randomUUID())).status).toBe(404);
    });

    it.each([
      ['a non-UUID id', 'not-a-uuid', ''],
      ['limit 0', randomUUID(), '?limit=0'],
      ['limit above the cap', randomUUID(), '?limit=201'],
      ['a negative cursor', randomUUID(), '?after=-1'],
      ['a non-numeric cursor', randomUUID(), '?after=abc'],
      ['a fractional limit', randomUUID(), '?limit=1.5'],
      ['an unknown parameter', randomUUID(), '?userId=x'],
    ])('answers 400 for %s', async (_name, id, query) => {
      expect((await log(id, query)).status).toBe(400);
    });
  });

  // Last on purpose: it appends an event the ledger cannot read, which
  // cannot be removed again (append-only), so the books stay "dirty".
  describe('unreadable events', () => {
    it('flags an unknown event type instead of failing the whole log', async () => {
      const { walletId } = await walletWithHistory();
      await ds.query(
        `INSERT INTO "events" ("event_id", "stream_id", "stream_version", "type", "schema_version", "payload")
         VALUES ($1, $2, 6, 'FromTheFuture', 1, '{"x":1}')`,
        [randomUUID(), walletId],
      );
      const res = await log(walletId, '?after=5');
      expect(res.status).toBe(200);
      expect(res.body.events).toHaveLength(1);
      expect(res.body.events[0]).toMatchObject({
        type: 'FromTheFuture',
        payload: { x: 1 },
      });
      expect(res.body.events[0].upcastError).toContain('FromTheFuture');
    });
  });
});

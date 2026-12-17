import Redis from 'ioredis';
import {
  CSRF,
  Harness,
  boot,
  clearRateLimits,
  cookieHeader,
  issuer,
  testRedis,
  tokenPair,
} from './helpers';
import { USER_A } from '../support/tokens';
import { registry } from '../../src/observability/metrics';

/** Current value of one labelled counter series (0 when never incremented). */
async function counter(
  name: string,
  labels: Record<string, string>,
): Promise<number> {
  const metric = (await registry.getMetricsAsJSON()).find(
    (m) => m.name === name,
  );
  return (metric?.values ?? [])
    .filter((v) => Object.entries(labels).every(([k, x]) => v.labels[k] === x))
    .reduce((sum, v) => sum + v.value, 0);
}

describe('BFF session (integration)', () => {
  let h: Harness;
  let redis: Redis;

  beforeAll(async () => {
    h = await boot();
    redis = testRedis();
  });
  afterAll(async () => {
    await h.close();
    redis.disconnect();
  });
  beforeEach(async () => {
    h.ledger.reset();
    await clearRateLimits(redis);
  });

  const setCookies = (res: { headers: Record<string, unknown> }) =>
    (res.headers['set-cookie'] as string[]) ?? [];

  it('login: tokens become httpOnly SameSite=Strict cookies and never appear in the body', async () => {
    const pair = tokenPair();
    h.ledger.reply(() => ({ status: 200, body: pair }));
    const res = await h
      .http()
      .post('/auth/login')
      .set(CSRF)
      .send({ email: 'alice@example.com', password: 'secret-pass' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ userId: USER_A, role: 'user' });
    expect(JSON.stringify(res.body)).not.toContain(pair.accessToken);
    expect(JSON.stringify(res.body)).not.toContain(pair.refreshToken);
    const cookies = setCookies(res);
    const access = cookies.find((c) => c.startsWith('bff_at='))!;
    const refresh = cookies.find((c) => c.startsWith('bff_rt='))!;
    for (const c of [access, refresh]) {
      expect(c).toMatch(/HttpOnly/i);
      expect(c).toMatch(/SameSite=Strict/i);
    }
    expect(access).toMatch(/Path=\/;/);
    expect(refresh).toMatch(/Path=\/auth/);
    expect(h.ledger.requests[0].body).toEqual({
      email: 'alice@example.com',
      password: 'secret-pass',
    });
  });

  it('login with wrong credentials is 401 with a sanitized body and no cookies', async () => {
    h.ledger.reply(() => ({
      status: 401,
      body: { statusCode: 401, message: 'Invalid credentials', stack: 'at x' },
    }));
    const res = await h
      .http()
      .post('/auth/login')
      .set(CSRF)
      .send({ email: 'a@b.co', password: 'x' });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      statusCode: 401,
      message: 'Invalid credentials',
    });
    expect(setCookies(res)).toHaveLength(0);
  });

  it('register answers 201 and sets the session', async () => {
    h.ledger.reply(() => ({ status: 201, body: tokenPair() }));
    const res = await h
      .http()
      .post('/auth/register')
      .set(CSRF)
      .send({ email: 'new@example.com', password: 'long-enough-1' });
    expect(res.status).toBe(201);
    expect(setCookies(res).some((c) => c.startsWith('bff_at='))).toBe(true);
  });

  it('refresh rotates both cookies using the refresh cookie', async () => {
    const next = tokenPair();
    h.ledger.reply(() => ({ status: 200, body: next }));
    const old = tokenPair();
    const res = await h
      .http()
      .post('/auth/refresh')
      .set(CSRF)
      .set('Cookie', `bff_rt=${encodeURIComponent(old.refreshToken)}`)
      .send();
    expect(res.status).toBe(200);
    expect(h.ledger.requests[0].body).toEqual({
      refreshToken: old.refreshToken,
    });
    expect(setCookies(res)).toHaveLength(2);
  });

  it('a rejected refresh token clears the session cookies (401)', async () => {
    h.ledger.reply(() => ({
      status: 401,
      body: { message: 'Invalid refresh token' },
    }));
    const res = await h
      .http()
      .post('/auth/refresh')
      .set(CSRF)
      .set('Cookie', `bff_rt=${encodeURIComponent(tokenPair().refreshToken)}`)
      .send();
    expect(res.status).toBe(401);
    expect(
      setCookies(res).every((c) => /Expires=Thu, 01 Jan 1970/.test(c)),
    ).toBe(true);
  });

  it('refresh without a cookie is 401 and never calls ledger', async () => {
    const res = await h.http().post('/auth/refresh').set(CSRF).send();
    expect(res.status).toBe(401);
    expect(h.ledger.requests).toHaveLength(0);
  });

  it('logout clears both cookies (204)', async () => {
    const res = await h.http().post('/auth/logout').set(CSRF).send();
    expect(res.status).toBe(204);
    expect(setCookies(res)).toHaveLength(2);
    expect(h.ledger.requests).toHaveLength(0);
  });

  it('logout revokes the refresh token in ledger and still clears cookies if ledger fails', async () => {
    const pair = tokenPair();
    h.ledger.reply(() => ({ status: 204, body: undefined }));
    const ok = await h
      .http()
      .post('/auth/logout')
      .set(CSRF)
      .set('Cookie', `bff_rt=${encodeURIComponent(pair.refreshToken)}`)
      .send();
    expect(ok.status).toBe(204);
    expect(h.ledger.requests[0].url).toBe('/auth/logout');
    expect(h.ledger.requests[0].body).toEqual({
      refreshToken: pair.refreshToken,
    });

    h.ledger.reply(() => ({ status: 503, body: { message: 'down' } }));
    const down = await h
      .http()
      .post('/auth/logout')
      .set(CSRF)
      .set('Cookie', `bff_rt=${encodeURIComponent(pair.refreshToken)}`)
      .send();
    expect(down.status).toBe(204);
    expect(setCookies(down)).toHaveLength(2);
  });

  // Review findings (ultrareview): a successful logout (ledger answers 204
  // without a body) was counted as outcome="bad_body", and a failed revocation
  // was swallowed without any signal.
  it('a successful logout is no failed upstream call and counts as revoked', async () => {
    const badBody = { upstream: 'ledger', outcome: 'bad_body' };
    const revoked = { outcome: 'revoked' };
    const before = [
      await counter('bff_upstream_requests_total', badBody),
      await counter('bff_session_revocations_total', revoked),
    ];
    h.ledger.reply(() => ({ status: 204, body: undefined }));
    const res = await h
      .http()
      .post('/auth/logout')
      .set(CSRF)
      .set('Cookie', `bff_rt=${encodeURIComponent(tokenPair().refreshToken)}`)
      .send();
    expect(res.status).toBe(204);
    expect(await counter('bff_upstream_requests_total', badBody)).toBe(
      before[0],
    );
    expect(await counter('bff_session_revocations_total', revoked)).toBe(
      before[1] + 1,
    );
  });

  it.each([503, 429])(
    'logout counts a failed revocation (ledger %i) but still clears the cookies',
    async (status) => {
      const failed = { outcome: 'failed' };
      const before = await counter('bff_session_revocations_total', failed);
      h.ledger.reply(() => ({ status, body: { message: 'no' } }));
      const res = await h
        .http()
        .post('/auth/logout')
        .set(CSRF)
        .set('Cookie', `bff_rt=${encodeURIComponent(tokenPair().refreshToken)}`)
        .send();
      expect(res.status).toBe(204);
      expect(setCookies(res)).toHaveLength(2);
      expect(await counter('bff_session_revocations_total', failed)).toBe(
        before + 1,
      );
    },
  );

  // Security review: logout was the only auth route without a BFF limit, so an
  // anonymous flood could exhaust ledger's shared per-address bucket and stop
  // every real revocation.
  it('logout is rate limited per client address (31st attempt is 429)', async () => {
    const out = () =>
      h
        .http()
        .post('/auth/logout')
        .set(CSRF)
        .set('Cookie', `bff_rt=${encodeURIComponent(tokenPair().refreshToken)}`)
        .send();
    h.ledger.reply(() => ({ status: 204, body: undefined }));
    for (let i = 0; i < 30; i++) expect((await out()).status).toBe(204);
    const blocked = await out();
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('logout does not call ledger for a cookie that is not shaped like a token', async () => {
    const res = await h
      .http()
      .post('/auth/logout')
      .set(CSRF)
      .set('Cookie', 'bff_rt=not-a-token')
      .send();
    expect(res.status).toBe(204);
    expect(setCookies(res)).toHaveLength(2);
    expect(h.ledger.requests).toHaveLength(0);
  });

  it('GET /auth/session: 200 with a valid cookie, 401 without or with a forged one', async () => {
    const ok = await h
      .http()
      .get('/auth/session')
      .set('Cookie', cookieHeader(tokenPair()));
    expect(ok.status).toBe(200);
    expect(ok.body.userId).toBe(USER_A);
    expect((await h.http().get('/auth/session')).status).toBe(401);
    const forged = issuer.sign({ sub: USER_A }, { kid: 'other' });
    expect(
      (
        await h
          .http()
          .get('/auth/session')
          .set('Cookie', cookieHeader({ accessToken: forged }))
      ).status,
    ).toBe(401);
  });

  it('validation: bad email, short password, unknown field are 400 and never reach ledger', async () => {
    for (const body of [
      { email: 'nope', password: 'longenough1' },
      { email: 'a@b.co', password: 'short' },
      { email: 'a@b.co', password: 'longenough1', role: 'admin' },
      { email: 'a@b.co', password: 'x'.repeat(129) },
    ]) {
      const res = await h.http().post('/auth/register').set(CSRF).send(body);
      expect(res.status).toBe(400);
    }
    expect(h.ledger.requests).toHaveLength(0);
  });

  it('login is rate limited per account: the 11th attempt is 429 with Retry-After', async () => {
    h.ledger.reply(() => ({
      status: 401,
      body: { message: 'Invalid credentials' },
    }));
    const statuses: number[] = [];
    let last: { headers: Record<string, string> } | undefined;
    for (let i = 0; i < 11; i++) {
      const res = await h
        .http()
        .post('/auth/login')
        .set(CSRF)
        .send({ email: 'victim@example.com', password: `guess-${i}` });
      statuses.push(res.status);
      last = res;
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(Number(last!.headers['retry-after'])).toBeGreaterThan(0);
    // another account is unaffected
    const other = await h
      .http()
      .post('/auth/login')
      .set(CSRF)
      .send({ email: 'someone-else@example.com', password: 'x' });
    expect(other.status).toBe(401);
  });

  it('CSRF: a state-changing call without the header or with a foreign Origin is 403 and reaches nothing', async () => {
    const noHeader = await h
      .http()
      .post('/auth/login')
      .set('Origin', 'http://localhost:3000')
      .send({ email: 'a@b.co', password: 'x' });
    expect(noHeader.status).toBe(403);
    const foreign = await h
      .http()
      .post('/auth/login')
      .set({ Origin: 'https://evil.example', 'X-Requested-With': 'bff' })
      .send({ email: 'a@b.co', password: 'x' });
    expect(foreign.status).toBe(403);
    expect(h.ledger.requests).toHaveLength(0);
  });
});

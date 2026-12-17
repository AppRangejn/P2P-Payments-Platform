import { randomUUID } from 'crypto';
import { api, createTestApp, TestApp } from './helpers';

/**
 * F4: refresh-token rotation. After a refresh (or a new login) only the
 * newest refresh token may work; an older one must be rejected, otherwise a
 * stolen refresh token stays usable for its whole lifetime (7 days).
 *
 * The starter stores bcrypt(refreshToken). bcrypt only reads the first 72
 * bytes, which for a JWT is the header plus the first characters of the
 * payload — identical for every token of a user — so every old token matches.
 */
describe('Refresh token rotation (integration, F4)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t?.app.close();
  });

  async function register() {
    const email = `refresh-${randomUUID()}@example.com`;
    const res = await api(t.baseUrl, 'POST', '/auth/register', undefined, {
      email,
      password: 'password123',
    });
    expect(res.status).toBe(201);
    return { email, refreshToken: res.body.refreshToken as string };
  }

  const refresh = (refreshToken: string) =>
    api(t.baseUrl, 'POST', '/auth/refresh', undefined, { refreshToken });

  it('rejects a refresh token that was already rotated', async () => {
    const { refreshToken: first } = await register();
    const rotated = await refresh(first);
    expect(rotated.status).toBe(201);
    expect(rotated.body.refreshToken).not.toBe(first);

    expect((await refresh(first)).status).toBe(401);
    // The newest one still works.
    expect((await refresh(rotated.body.refreshToken)).status).toBe(201);
  });

  it('rejects the previous refresh token after a new login', async () => {
    const { email, refreshToken: first } = await register();
    const login = await api(t.baseUrl, 'POST', '/auth/login', undefined, {
      email,
      password: 'password123',
    });
    expect(login.status).toBe(201);
    expect((await refresh(first)).status).toBe(401);
  });

  it('lets only one of two parallel refreshes with the same token succeed', async () => {
    const { refreshToken } = await register();
    const results = await Promise.all([
      refresh(refreshToken),
      refresh(refreshToken),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 401]);
  });

  it('logout revokes the refresh token and is idempotent', async () => {
    const { refreshToken } = await register();
    const out = () =>
      api(t.baseUrl, 'POST', '/auth/logout', undefined, { refreshToken });
    expect((await out()).status).toBe(204);
    expect((await refresh(refreshToken)).status).toBe(401);
    // Repeating it, or sending garbage, is not an error and not an oracle.
    expect((await out()).status).toBe(204);
    expect(
      (
        await api(t.baseUrl, 'POST', '/auth/logout', undefined, {
          refreshToken: 'garbage',
        })
      ).status,
    ).toBe(204);
  });

  it('a stale logout does not kill a newer session', async () => {
    const { email, refreshToken: old } = await register();
    const login = await api(t.baseUrl, 'POST', '/auth/login', undefined, {
      email,
      password: 'password123',
    });
    await api(t.baseUrl, 'POST', '/auth/logout', undefined, {
      refreshToken: old,
    });
    expect((await refresh(login.body.refreshToken)).status).toBe(201);
  });

  it('treats emails case-insensitively (no look-alike accounts)', async () => {
    const { email } = await register();
    const upper = ' ' + email.toUpperCase() + ' ';
    const dup = await api(t.baseUrl, 'POST', '/auth/register', undefined, {
      email: upper,
      password: 'password123',
    });
    expect(dup.status).toBe(409);
    const login = await api(t.baseUrl, 'POST', '/auth/login', undefined, {
      email: upper,
      password: 'password123',
    });
    expect(login.status).toBe(201);
  });
});

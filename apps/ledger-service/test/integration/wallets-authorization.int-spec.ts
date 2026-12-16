import { randomUUID } from 'crypto';
import { api, createTestApp, createWallet, registerUser, TestApp } from './helpers';

/**
 * F2 — IDOR + missing validation on /wallets/:id (spec §3.2, category 2).
 * The controller passes the path id straight to the service, which loads the
 * wallet by id only: any authenticated user can read, debit or credit any
 * wallet whose id they know. The id is not validated as a UUID either, so
 * garbage reaches Postgres and surfaces as a 500.
 *
 * Expected behaviour: a wallet that is not yours is indistinguishable from a
 * wallet that doesn't exist (404, no enumeration); malformed ids are a 400.
 */
describe('F2: wallet ownership and id validation (integration)', () => {
  let t: TestApp;
  let ownerToken: string;
  let attackerToken: string;
  let victimWalletId: string;

  beforeAll(async () => {
    t = await createTestApp();
    ownerToken = await registerUser(t.baseUrl);
    attackerToken = await registerUser(t.baseUrl);
    victimWalletId = await createWallet(t.baseUrl, ownerToken, 100);
  });
  afterAll(async () => {
    await t?.app.close();
  });

  async function ownerBalance(): Promise<number> {
    const res = await api(t.baseUrl, 'GET', `/wallets/${victimWalletId}`, ownerToken);
    expect(res.status).toBe(200);
    return Number(res.body.balance);
  }

  it("does not let another user read someone else's wallet", async () => {
    const res = await api(t.baseUrl, 'GET', `/wallets/${victimWalletId}`, attackerToken);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('balance');
  });

  it("does not let another user withdraw from someone else's wallet", async () => {
    const res = await api(
      t.baseUrl,
      'POST',
      `/wallets/${victimWalletId}/withdraw`,
      attackerToken,
      { amount: '60' },
    );
    expect(res.status).toBe(404);
    expect(await ownerBalance()).toBe(100);
  });

  it("does not let another user deposit into someone else's wallet", async () => {
    const res = await api(
      t.baseUrl,
      'POST',
      `/wallets/${victimWalletId}/deposit`,
      attackerToken,
      { amount: '1' },
    );
    expect(res.status).toBe(404);
    expect(await ownerBalance()).toBe(100);
  });

  it('still lets the owner read and use their own wallet', async () => {
    expect(await ownerBalance()).toBe(100);
    const res = await api(
      t.baseUrl,
      'POST',
      `/wallets/${victimWalletId}/withdraw`,
      ownerToken,
      { amount: '10' },
    );
    expect(res.status).toBe(201);
    expect(await ownerBalance()).toBe(90);
  });

  it('answers a foreign wallet exactly like a non-existent one (no id enumeration)', async () => {
    const foreign = await api(t.baseUrl, 'GET', `/wallets/${victimWalletId}`, attackerToken);
    const missing = await api(t.baseUrl, 'GET', `/wallets/${randomUUID()}`, attackerToken);
    expect(foreign.status).toBe(404);
    expect(foreign).toEqual(missing);
  });

  it.each([
    ['GET', ''],
    ['POST', '/deposit'],
    ['POST', '/withdraw'],
  ])('rejects unauthenticated requests with 401 (%s /wallets/:id%s)', async (method, suffix) => {
    const res = await api(
      t.baseUrl,
      method,
      `/wallets/${victimWalletId}${suffix}`,
      undefined,
      method === 'POST' ? { amount: '1' } : undefined,
    );
    expect(res.status).toBe(401);
    expect(await ownerBalance()).toBeGreaterThan(0);
  });

  it.each([
    ['GET', 'not-a-uuid'],
    ['POST', 'not-a-uuid/deposit'],
    ['POST', 'not-a-uuid/withdraw'],
  ])('rejects a malformed wallet id with 400 (%s /wallets/%s)', async (method, path) => {
    const res = await api(
      t.baseUrl,
      method,
      `/wallets/${path}`,
      ownerToken,
      method === 'POST' ? { amount: '1' } : undefined,
    );
    expect(res.status).toBe(400);
  });
});

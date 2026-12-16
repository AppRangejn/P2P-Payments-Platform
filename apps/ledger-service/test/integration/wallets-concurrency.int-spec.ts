import { DataSource } from 'typeorm';
import { api, createTestApp, createWallet, registerUser, TestApp } from './helpers';

/**
 * F1 — concurrent access to one wallet (spec §3.2, category 1).
 * WalletsService.withdraw/deposit do read → compute → save in separate
 * statements without a lock or version check, so parallel requests overwrite
 * each other's result (lost update) and withdrawals can exceed the balance.
 */
describe('F1: concurrent withdraw/deposit on one wallet (integration)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t?.app.close();
  });

  it('never lets parallel withdrawals spend more than the balance (no double spend)', async () => {
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token, 100);

    // 10 x 20 = 200 requested against a balance of 100: at most 5 may succeed.
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(t.baseUrl, 'POST', `/wallets/${walletId}/withdraw`, token, {
          amount: '20',
        }),
      ),
    );
    const succeeded = results.filter((r) => r.status === 201).length;
    const rejected = results.filter((r) => r.status === 400).length;
    const final = await api(t.baseUrl, 'GET', `/wallets/${walletId}`, token);

    expect(succeeded + rejected).toBe(10);
    expect(succeeded).toBe(5);
    // Money is conserved: what left the wallet equals what was paid out.
    expect(Number(final.body.balance)).toBe(100 - succeeded * 20);
    expect(Number(final.body.balance)).toBe(0);
  });

  it('applies every one of many parallel deposits (no lost update)', async () => {
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token);

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(t.baseUrl, 'POST', `/wallets/${walletId}/deposit`, token, {
          amount: '10',
        }),
      ),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);

    const final = await api(t.baseUrl, 'GET', `/wallets/${walletId}`, token);
    expect(Number(final.body.balance)).toBe(100);
  });

  it('answers 409 instead of waiting forever when the wallet stays locked', async () => {
    const token = await registerUser(t.baseUrl);
    const walletId = await createWallet(t.baseUrl, token, 100);

    // Another transaction holds the row lock and does not release it in time.
    const blocker = t.app.get(DataSource).createQueryRunner();
    await blocker.connect();
    await blocker.startTransaction();
    try {
      // Since the event-sourcing refactor the lock is on the projection row.
      await blocker.query(
        'SELECT account_id FROM account_balances WHERE account_id = $1 FOR UPDATE',
        [walletId],
      );
      const res = await api(t.baseUrl, 'POST', `/wallets/${walletId}/withdraw`, token, {
        amount: '10',
      });
      expect(res.status).toBe(409);
    } finally {
      await blocker.rollbackTransaction();
      await blocker.release();
    }
    const final = await api(t.baseUrl, 'GET', `/wallets/${walletId}`, token);
    expect(Number(final.body.balance)).toBe(100);
  });
});

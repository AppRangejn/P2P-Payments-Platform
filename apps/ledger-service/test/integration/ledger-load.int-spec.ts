import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { SERVICE_TOKEN } from '../../src/auth/token-keys';
import {
  api,
  ApiResponse,
  createTestApp,
  createWallet,
  registerUser,
  TestApp,
} from './helpers';
import { reconcile } from './reconcile';

/**
 * Race / load test (spec §6, "Навантажувальний тест"): many concurrent
 * commands against the same wallet whose total exceeds the balance only if
 * they all succeed. The saga's money-moving primitive is hold -> capture, so
 * that is what is raced here (transfer creation itself lives in payments).
 *
 * Besides the assertions it prints one summary line per scenario
 * (`[load] ...`); those numbers go into the README "Load test" section.
 * Timings are informational and never asserted (CI machines vary).
 */
describe('Ledger load / race test (integration)', () => {
  let t: TestApp;
  let ds: DataSource;
  const jwt = new JwtService();

  beforeAll(async () => {
    t = await createTestApp();
    ds = t.app.get(DataSource);
  });
  afterAll(async () => {
    await t?.app.close();
  });

  const subOf = (accessToken: string): string =>
    jwt.decode<{ sub: string }>(accessToken).sub;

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

  function call(userId: string, path: string, body: unknown) {
    return api(
      t.baseUrl,
      'POST',
      `/internal/v1${path}`,
      serviceToken(userId),
      body,
      { 'Idempotency-Key': randomUUID() },
    );
  }

  async function funded(amount: number) {
    const token = await registerUser(t.baseUrl);
    return {
      token,
      userId: subOf(token),
      walletId: await createWallet(t.baseUrl, token, amount),
    };
  }

  const wallet = async (o: { token: string; walletId: string }) =>
    (await api(t.baseUrl, 'GET', `/wallets/${o.walletId}`, o.token)).body;

  const placeHold = (
    o: { userId: string; walletId: string },
    amount: string,
  ) => {
    const holdId = randomUUID();
    return call(o.userId, '/holds', {
      holdId,
      accountId: o.walletId,
      amount,
      currency: 'USD',
      expiresInSeconds: 600,
      reference: `transfer:${holdId}`,
    }).then((res) => ({ res, holdId }));
  };

  /** Runs `fn` for every index at once and records each call's latency. */
  async function burst<T>(n: number, fn: (i: number) => Promise<T>) {
    const latencies: number[] = [];
    const started = performance.now();
    const results = await Promise.all(
      Array.from({ length: n }, async (_, i) => {
        const s = performance.now();
        const r = await fn(i);
        latencies.push(performance.now() - s);
        return r;
      }),
    );
    const wallMs = performance.now() - started;
    latencies.sort((a, b) => a - b);
    const pct = (p: number) =>
      latencies[
        Math.min(latencies.length - 1, Math.floor(p * latencies.length))
      ];
    return { results, wallMs, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99) };
  }

  const report = (
    name: string,
    n: number,
    b: { wallMs: number; p50: number; p95: number; p99: number },
    extra = '',
  ) =>
    // eslint-disable-next-line no-console
    console.log(
      `[load] ${name}: ${n} requests in ${b.wallMs.toFixed(0)} ms ` +
        `(${((n / b.wallMs) * 1000).toFixed(0)} req/s), latency ms ` +
        `p50=${b.p50.toFixed(0)} p95=${b.p95.toFixed(0)} p99=${b.p99.toFixed(0)}` +
        (extra ? `, ${extra}` : ''),
    );

  it('never reserves more than the balance under 200 concurrent holds, then captures exactly the reserved amount', async () => {
    const alice = await funded(1000); // 1000.00 USD
    const bob = await funded(0);

    // 200 x 10.00 = 2000.00 requested against 1000.00: exactly 100 may win.
    const b = await burst(200, () => placeHold(alice, '10.00'));
    const won = b.results.filter((r) => r.res.status === 201);
    const lost = b.results.filter((r) => r.res.status !== 201);
    report('200 parallel holds on one wallet', 200, b, `${won.length} won`);

    // Safety property: never more than the balance is reserved. A loser may
    // also be a lock-timeout 409 on a slow machine, so "exactly 100 win" is
    // not asserted; reserved money must match the winners to the cent.
    expect(won.length).toBeLessThanOrEqual(100);
    expect(won.length).toBeGreaterThan(0);
    // Losers are refused cleanly (insufficient funds) or ask for a retry
    // (lock timeout, 409); never a 5xx.
    for (const l of lost) expect([400, 409]).toContain(l.res.status);
    const reserved = BigInt(won.length) * 1000n; // minor units
    const afterHolds = await wallet(alice);
    expect(afterHolds.balance).toBe('1000.00');
    expect(BigInt(afterHolds.held.replace('.', ''))).toBe(reserved);
    expect(BigInt(afterHolds.available.replace('.', ''))).toBe(
      100000n - reserved,
    );

    // Capture every winning hold in parallel; a 409 (lock timeout) is retried
    // once the burst is over, so every hold ends captured exactly once.
    const c = await burst(won.length, (i) =>
      call(alice.userId, `/holds/${won[i].holdId}/capture`, {
        toAccountId: bob.walletId,
      }),
    );
    report('parallel captures into one wallet', won.length, c);
    for (let i = 0; i < won.length; i++) {
      let res = c.results[i];
      for (let n = 0; n < 5 && res.status === 409; n++) {
        res = await call(alice.userId, `/holds/${won[i].holdId}/capture`, {
          toAccountId: bob.walletId,
        });
      }
      expect(res.status).toBe(200);
    }

    const aliceEnd = await wallet(alice);
    expect(aliceEnd).toMatchObject({ held: '0.00' });
    expect(BigInt(aliceEnd.balance.replace('.', ''))).toBe(100000n - reserved);
    expect(BigInt((await wallet(bob)).balance.replace('.', ''))).toBe(reserved);
    expect(await reconcile(ds)).toEqual([]);
  }, 120000);

  it('captures one hold exactly once when 20 requests race for it', async () => {
    const alice = await funded(100);
    const bob = await funded(0);
    const { res, holdId } = await placeHold(alice, '40.00');
    expect(res.status).toBe(201);

    // Distinct idempotency keys: this is the saga-retry-with-new-key case,
    // so only the hold state machine stands between us and a double debit.
    const b = await burst(20, () =>
      call(alice.userId, `/holds/${holdId}/capture`, {
        toAccountId: bob.walletId,
      }),
    );
    report('20 parallel captures of one hold', 20, b);
    expect(b.results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of b.results.filter((r) => r.status !== 200)) {
      expect([409]).toContain(r.status);
    }
    expect(await wallet(alice)).toMatchObject({
      balance: '60.00',
      held: '0.00',
    });
    expect(await wallet(bob)).toMatchObject({ balance: '40.00' });
    expect(await reconcile(ds)).toEqual([]);
  }, 60000);

  it('keeps every invariant under a random mix of deposits, withdrawals, holds, releases and captures', async () => {
    const owners = await Promise.all(
      Array.from({ length: 8 }, () => funded(2000)),
    );
    // Deterministic pseudo-random sequence so a failure is reproducible.
    let seed = 20261216;
    const rnd = (max: number) => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed % max;
    };

    const ops = Array.from({ length: 300 }, () => ({
      kind: rnd(5),
      from: owners[rnd(owners.length)],
      to: owners[rnd(owners.length)],
      amount: `${1 + rnd(60)}.00`,
    }));

    const b = await burst(ops.length, async (i) => {
      const op = ops[i];
      switch (op.kind) {
        case 0:
          return api(
            t.baseUrl,
            'POST',
            `/wallets/${op.from.walletId}/deposit`,
            op.from.token,
            { amount: op.amount },
            { 'Idempotency-Key': randomUUID() },
          );
        case 1:
          return api(
            t.baseUrl,
            'POST',
            `/wallets/${op.from.walletId}/withdraw`,
            op.from.token,
            { amount: op.amount },
            { 'Idempotency-Key': randomUUID() },
          );
        default: {
          const { res, holdId } = await placeHold(op.from, op.amount);
          if (res.status !== 201) return res;
          // Mix of both terminal outcomes of a saga.
          return op.kind === 2
            ? call(op.from.userId, `/holds/${holdId}/release`, {})
            : call(op.from.userId, `/holds/${holdId}/capture`, {
                toAccountId: op.to.walletId,
              });
        }
      }
    });
    const statuses = new Map<number, number>();
    for (const r of b.results as ApiResponse[]) {
      statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
    }
    report(
      'random mix on 8 wallets',
      ops.length,
      b,
      `statuses ${JSON.stringify(Object.fromEntries(statuses))}`,
    );

    // Business refusals and lock contention are fine; server errors are not.
    expect([...statuses.keys()].filter((s) => s >= 500)).toEqual([]);
    for (const o of owners) {
      const w = await wallet(o);
      // available = posted - held, never negative (string compare via bigint
      // on minor units to avoid float math).
      const minor = (s: string) => BigInt(s.replace('.', ''));
      expect(minor(w.available)).toBeGreaterThanOrEqual(0n);
      expect(minor(w.available)).toBe(minor(w.balance) - minor(w.held));
    }
    expect(await reconcile(ds)).toEqual([]);
  }, 120000);
});

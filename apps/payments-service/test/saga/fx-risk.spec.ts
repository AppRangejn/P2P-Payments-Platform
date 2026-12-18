import { StaticRateProvider, assertNoArbitrage } from '../../src/fx/fx';
import { assessRisk } from '../../src/risk/risk';
import { parseFxRates } from '../../src/saga/saga-executor';

const now = new Date('2026-12-16T12:00:00Z');
const quoteId = '11111111-1111-4111-8111-111111111111';

describe('StaticRateProvider', () => {
  const fx = new StaticRateProvider(
    { 'USD/UAH': '41.25', 'UAH/USD': '0.0242' },
    60,
  );

  it('prices with the shared rounding rule and a TTL', () => {
    const q = fx.quote('USD', 'UAH', 5000n, now, quoteId);
    expect(q).toEqual({
      quoteId,
      rate: '41.25',
      creditMinor: 206250n,
      expiresAt: new Date(now.getTime() + 60_000),
    });
  });

  it('returns nothing for an unsupported pair', () => {
    expect(fx.quote('USD', 'EUR', 5000n, now, quoteId)).toBeUndefined();
  });

  it('refuses a conversion that rounds to zero (a free debit)', () => {
    expect(fx.quote('UAH', 'USD', 1n, now, quoteId)).toBeUndefined();
  });

  it('refuses a credit that would not fit a bigint column', () => {
    const huge = new StaticRateProvider(
      { 'USD/UAH': '999999999999.999999999999' },
      60,
    );
    // ledger's own vector: this converts to 1e23 minor units > 2^63 - 1
    expect(huge.quote('USD', 'UAH', 10n ** 11n, now, quoteId)).toBeUndefined();
  });

  it('rejects a malformed table at construction', () => {
    expect(() => new StaticRateProvider({ 'USD/UAH': '0' }, 60)).toThrow();
    expect(() => new StaticRateProvider({ USDUAH: '41' }, 60)).toThrow();
    expect(() => new StaticRateProvider({ 'USD/UAH': '4e1' }, 60)).toThrow();
  });

  it('rejects a rate table with an arbitrage cycle', () => {
    expect(
      () =>
        new StaticRateProvider({ 'USD/EUR': '0.92', 'EUR/USD': '1.087' }, 60),
    ).toThrow(/arbitrage/);
    expect(
      () =>
        new StaticRateProvider(
          { 'USD/UAH': '41', 'UAH/EUR': '0.0233', 'EUR/USD': '1.05' },
          60,
        ),
    ).toThrow(/arbitrage/);
    expect(
      () =>
        new StaticRateProvider({ 'USD/EUR': '0.92', 'EUR/USD': '1.086' }, 60),
    ).not.toThrow();
  });

  it('rejects a profitable cycle of any length (4 currencies)', () => {
    const cycle = {
      'AAA/BBB': '2',
      'BBB/CCC': '2',
      'CCC/DDD': '2',
      'DDD/AAA': '0.13',
    };
    expect(() => assertNoArbitrage(cycle)).toThrow(/arbitrage/);
    expect(() =>
      assertNoArbitrage({ ...cycle, 'DDD/AAA': '0.125' }),
    ).not.toThrow();
  });

  it('accepts the default rate table', () => {
    expect(
      () =>
        new StaticRateProvider(
          parseFxRates(
            'USD/UAH=41.25,UAH/USD=0.0242,USD/EUR=0.92,EUR/USD=1.086,EUR/UAH=44.8,UAH/EUR=0.0223',
          ),
          60,
        ),
    ).not.toThrow();
  });

  it('parses the env format', () => {
    expect(parseFxRates('USD/UAH=41.25, EUR/USD=1.087')).toEqual({
      'USD/UAH': '41.25',
      'EUR/USD': '1.087',
    });
    expect(parseFxRates('')).toEqual({});
  });
});

describe('assessRisk', () => {
  const policy = {
    maxTransferMinor: 100_000n,
    blockedRecipients: new Set(['bad@example.com']),
  };

  it('passes an ordinary transfer', () => {
    expect(
      assessRisk(policy, { amountMinor: 100_000n, toIdentifier: 'a@b.co' }),
    ).toEqual({ ok: true });
  });

  it('refuses above the cap, allows exactly the cap', () => {
    expect(
      assessRisk(policy, { amountMinor: 100_001n, toIdentifier: 'a@b.co' }),
    ).toEqual({ ok: false, reason: 'risk_limit_exceeded' });
  });

  it('cap 0 means no cap', () => {
    expect(
      assessRisk(
        { ...policy, maxTransferMinor: 0n },
        { amountMinor: 10n ** 11n, toIdentifier: 'a@b.co' },
      ),
    ).toEqual({ ok: true });
  });

  it('hides a blocked recipient behind recipient_unavailable', () => {
    expect(
      assessRisk(policy, { amountMinor: 1n, toIdentifier: 'bad@example.com' }),
    ).toEqual({ ok: false, reason: 'recipient_unavailable' });
  });
});

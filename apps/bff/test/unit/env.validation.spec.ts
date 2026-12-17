import 'reflect-metadata';
import { validateEnv } from '../../src/config/env.validation';

const base = {
  LEDGER_SERVICE_URL: 'http://ledger-service:3001',
  PAYMENTS_SERVICE_URL: 'http://payments-service:3002',
  NOTIFICATIONS_SERVICE_URL: 'http://notifications-service:3003',
  CORS_ORIGINS: 'http://localhost:3000',
  JWT_ACCESS_PUBLIC_KEY_FILES: '/run/keys/public/access.pub',
  RATE_LIMIT_ENABLED: 'false',
};

describe('validateEnv', () => {
  const env = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = env;
  });

  it('accepts a minimal valid config and applies defaults', () => {
    const v = validateEnv(base);
    expect(v.PORT).toBe(3004);
    expect(v.COOKIE_SECURE).toBe('false');
    expect(v.UPSTREAM_RETRIES).toBe(2);
  });

  it.each([
    'LEDGER_SERVICE_URL',
    'CORS_ORIGINS',
    'JWT_ACCESS_PUBLIC_KEY_FILES',
  ])('fails fast without %s', (key) => {
    const rest: Record<string, string> = { ...base };
    delete rest[key];
    expect(() => validateEnv(rest)).toThrow(key);
  });

  it('the text "false" stays false (no implicit boolean conversion)', () => {
    expect(validateEnv({ ...base, COOKIE_SECURE: 'false' }).COOKIE_SECURE).toBe(
      'false',
    );
    expect(() => validateEnv({ ...base, COOKIE_SECURE: 'yes' })).toThrow(
      'COOKIE_SECURE',
    );
  });

  it('production refuses insecure cookies and disabled rate limits', () => {
    process.env.NODE_ENV = 'production';
    const prod = { ...base, REDIS_HOST: 'redis' };
    expect(() =>
      validateEnv({
        ...prod,
        COOKIE_SECURE: 'false',
        RATE_LIMIT_ENABLED: 'true',
      }),
    ).toThrow('COOKIE_SECURE');
    expect(() =>
      validateEnv({
        ...prod,
        COOKIE_SECURE: 'true',
        RATE_LIMIT_ENABLED: 'false',
      }),
    ).toThrow('RATE_LIMIT_ENABLED');
    expect(
      validateEnv({
        ...prod,
        COOKIE_SECURE: 'true',
        RATE_LIMIT_ENABLED: 'true',
      }).PORT,
    ).toBe(3004);
  });

  it('production requires REDIS_HOST', () => {
    process.env.NODE_ENV = 'production';
    expect(() =>
      validateEnv({
        ...base,
        COOKIE_SECURE: 'true',
        RATE_LIMIT_ENABLED: 'true',
      }),
    ).toThrow('REDIS_HOST');
  });
});

import 'reflect-metadata';
import { validateEnv } from '../../src/config/env.validation';

const base = {
  DATABASE_HOST: 'db',
  DATABASE_USER: 'u',
  DATABASE_PASSWORD: 'p',
  DATABASE_NAME: 'n',
  LEDGER_SERVICE_URL: 'http://ledger-service:3001',
  JWT_ACCESS_PUBLIC_KEY_FILES: '/run/keys/public/access.pub',
  SERVICE_TOKEN_PRIVATE_KEY_FILE: '/run/keys/private/service.key',
  KAFKA_BROKERS: 'kafka:9092',
};

describe('validateEnv', () => {
  it('accepts a complete environment and applies defaults', () => {
    const env = validateEnv({ ...base });
    expect(env.PORT).toBe(3002);
    expect(env.DATABASE_PORT).toBe(5432);
    expect(env.CORS_ORIGINS).toBe('');
  });

  it.each(Object.keys(base))('refuses to start without %s', (key) => {
    const config: Record<string, unknown> = { ...base };
    delete config[key];
    expect(() => validateEnv(config)).toThrow(/Invalid environment/);
  });

  it('rejects a malformed ledger URL', () => {
    expect(() =>
      validateEnv({ ...base, LEDGER_SERVICE_URL: 'not a url' }),
    ).toThrow(/LEDGER_SERVICE_URL/);
  });

  it('never prints values (they may be secrets)', () => {
    expect.assertions(1);
    try {
      validateEnv({ ...base, DATABASE_PORT: 'hunter2-secret' });
    } catch (e) {
      expect((e as Error).message).not.toContain('hunter2-secret');
    }
  });

  it('parses WORKER_ENABLED as a real boolean ("false" must not become true)', () => {
    expect(
      validateEnv({ ...base, WORKER_ENABLED: 'false' }).WORKER_ENABLED,
    ).toBe(false);
    expect(
      validateEnv({ ...base, WORKER_ENABLED: 'true' }).WORKER_ENABLED,
    ).toBe(true);
    expect(() => validateEnv({ ...base, WORKER_ENABLED: 'yes' })).toThrow(
      /WORKER_ENABLED/,
    );
  });

  it('requires the hold to outlive twice the saga deadline', () => {
    expect(() =>
      validateEnv({
        ...base,
        SAGA_DEADLINE_SECONDS: '600',
        HOLD_EXPIRES_SECONDS: '900',
      }),
    ).toThrow(/HOLD_EXPIRES_SECONDS/);
  });

  it('keeps the worker lease longer than one ledger call', () => {
    expect(() =>
      validateEnv({
        ...base,
        WORKER_LEASE_SECONDS: '5',
        LEDGER_TIMEOUT_MS: '9000',
      }),
    ).toThrow(/WORKER_LEASE_SECONDS/);
  });

  it('caps SAGA_MAX_AGE well below ledger idempotency-key retention', () => {
    expect(() =>
      validateEnv({ ...base, SAGA_MAX_AGE_SECONDS: '86400' }),
    ).toThrow(/SAGA_MAX_AGE_SECONDS/);
  });
});

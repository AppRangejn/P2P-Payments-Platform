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
  REDIS_HOST: 'redis',
};

describe('validateEnv', () => {
  it('accepts a complete environment and applies defaults', () => {
    const env = validateEnv({ ...base });
    expect(env.PORT).toBe(3002);
    expect(env.DATABASE_PORT).toBe(5432);
    expect(env.CORS_ORIGINS).toBe('');
  });

  it.each(Object.keys(base).filter((k) => k !== 'REDIS_HOST'))(
    'refuses to start without %s',
    (key) => {
      const config: Record<string, unknown> = { ...base };
      delete config[key];
      expect(() => validateEnv(config)).toThrow(/Invalid environment/);
    },
  );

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

describe('validateEnv: rate limits and retention', () => {
  const noRedis = { ...base, REDIS_HOST: undefined };

  it('requires a Redis host while limits are on (the default)', () => {
    expect(() => validateEnv({ ...noRedis })).toThrow(/REDIS_HOST/);
    expect(() => validateEnv({ ...base })).not.toThrow();
  });

  it('does not need Redis when limits are explicitly off', () => {
    expect(() =>
      validateEnv({ ...noRedis, RATE_LIMIT_ENABLED: 'false' }),
    ).not.toThrow();
  });

  it('refuses to switch limits off in production', () => {
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        RATE_LIMIT_ENABLED: 'false',
      }),
    ).toThrow(/not allowed in production/);
    expect(() =>
      validateEnv({ ...base, NODE_ENV: 'production' }),
    ).not.toThrow();
  });

  it('rejects anything but "true"/"false" (no accidental "off")', () => {
    expect(() => validateEnv({ ...base, RATE_LIMIT_ENABLED: '0' })).toThrow(
      /RATE_LIMIT_ENABLED/,
    );
  });

  it('has sane retention defaults and bounds', () => {
    const env = validateEnv({ ...base });
    expect(env.OUTBOX_RETENTION_HOURS).toBe(168);
    expect(env.RETENTION_BATCH_SIZE).toBe(1000);
    expect(() => validateEnv({ ...base, OUTBOX_RETENTION_HOURS: 0 })).toThrow(
      /OUTBOX_RETENTION_HOURS/,
    );
  });
});

import 'reflect-metadata';
import { validateEnv } from '../../src/config/env.validation';

const base = {
  DATABASE_HOST: 'h',
  DATABASE_USER: 'u',
  DATABASE_PASSWORD: 'p',
  DATABASE_NAME: 'n',
  JWT_ACCESS_PRIVATE_KEY_FILE: '/k',
  SERVICE_TOKEN_PUBLIC_KEY_FILES: '/s',
  JWT_REFRESH_SECRET_FILE: '/r',
  REDIS_HOST: 'redis',
};

describe('env validation: outbox relay', () => {
  it('requires brokers while the relay is on', () => {
    expect(() => validateEnv({ ...base })).toThrow(/KAFKA_BROKERS/);
    expect(() => validateEnv({ ...base, KAFKA_BROKERS: 'kafka' })).toThrow(
      /KAFKA_BROKERS/,
    );
  });

  it('accepts one or several host:port brokers', () => {
    expect(
      validateEnv({ ...base, KAFKA_BROKERS: 'kafka:9092' }).KAFKA_BROKERS,
    ).toBe('kafka:9092');
    expect(() =>
      validateEnv({ ...base, KAFKA_BROKERS: 'a:9092,b:9092' }),
    ).not.toThrow();
  });

  it('does not need brokers when the relay is off', () => {
    expect(() =>
      validateEnv({ ...base, OUTBOX_RELAY_INTERVAL_MS: '0' }),
    ).not.toThrow();
  });

  it('bounds batch size and publish timeout', () => {
    const on = { ...base, KAFKA_BROKERS: 'k:9092' };
    expect(() =>
      validateEnv({ ...on, OUTBOX_RELAY_BATCH_SIZE: '0' }),
    ).toThrow();
    expect(() =>
      validateEnv({ ...on, OUTBOX_PUBLISH_TIMEOUT_MS: '999999' }),
    ).toThrow();
  });
});

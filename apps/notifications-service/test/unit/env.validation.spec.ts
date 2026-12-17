import 'reflect-metadata';
import { validateEnv } from '../../src/config/env.validation';

const base = {
  DATABASE_HOST: 'db',
  DATABASE_USER: 'u',
  DATABASE_PASSWORD: 'p',
  DATABASE_NAME: 'n',
  JWT_ACCESS_PUBLIC_KEY_FILES: '/run/keys/public/access.pub',
  KAFKA_BROKERS: 'kafka:9092',
  // Tickets are the default WebSocket login, so their key is required.
  JWT_TICKET_PUBLIC_KEY_FILES: '/run/keys/public/ticket.pub',
};

describe('validateEnv', () => {
  it('accepts a minimal valid environment with safe defaults', () => {
    const env = validateEnv(base);
    expect(env).toMatchObject({
      PORT: 3003,
      CONSUMER_ENABLED: 'true',
      WS_ALLOWED_ORIGINS: '',
      WS_MAX_CONNECTIONS_PER_USER: 5,
    });
  });

  // Review finding (ultrareview): the default used to be 'true', so a
  // deployment that left the variable unset still accepted raw access tokens.
  it('raw-token WebSocket login is off unless explicitly enabled', () => {
    expect(validateEnv(base).WS_TOKEN_AUTH_ENABLED).toBe('false');
    expect(
      validateEnv({ ...base, WS_TOKEN_AUTH_ENABLED: 'true' })
        .WS_TOKEN_AUTH_ENABLED,
    ).toBe('true');
  });

  it('tickets-only (the default) needs the ticket public key', () => {
    const copy: Record<string, string> = { ...base };
    delete copy.JWT_TICKET_PUBLIC_KEY_FILES;
    expect(() => validateEnv(copy)).toThrow(/JWT_TICKET_PUBLIC_KEY_FILES/);
    expect(() =>
      validateEnv({ ...copy, WS_TOKEN_AUTH_ENABLED: 'true' }),
    ).not.toThrow();
  });

  it('requires brokers only while the consumer is enabled', () => {
    expect(() => validateEnv({ ...base, KAFKA_BROKERS: '' })).toThrow(
      /KAFKA_BROKERS/,
    );
    expect(() =>
      validateEnv({ ...base, KAFKA_BROKERS: '', CONSUMER_ENABLED: 'false' }),
    ).not.toThrow();
  });

  it('treats the text "false" as false, not as a truthy string', () => {
    const env = validateEnv({ ...base, CONSUMER_ENABLED: 'false' });
    expect(env.CONSUMER_ENABLED).toBe('false');
  });

  it('requires the public key and database settings (no code fallbacks)', () => {
    const without = (key: keyof typeof base) => {
      const copy: Record<string, string> = { ...base };
      delete copy[key];
      return copy;
    };
    expect(() => validateEnv(without('JWT_ACCESS_PUBLIC_KEY_FILES'))).toThrow(
      /JWT_ACCESS_PUBLIC_KEY_FILES/,
    );
    expect(() => validateEnv(without('DATABASE_PASSWORD'))).toThrow(
      /DATABASE_PASSWORD/,
    );
  });

  it('production refuses raw-token WebSocket login (tickets only)', () => {
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        REDIS_HOST: 'redis',
        WS_TOKEN_AUTH_ENABLED: 'true',
      }),
    ).toThrow('WS_TOKEN_AUTH_ENABLED');
  });

  it('requires Redis in production (cross-instance fan-out)', () => {
    expect(() => validateEnv({ ...base, NODE_ENV: 'production' })).toThrow(
      /REDIS_HOST/,
    );
    expect(() =>
      validateEnv({
        ...base,
        NODE_ENV: 'production',
        REDIS_HOST: 'redis',
        WS_TOKEN_AUTH_ENABLED: 'false',
        JWT_TICKET_PUBLIC_KEY_FILES: '/run/keys/public/ticket.pub',
      }),
    ).not.toThrow();
  });

  it('does not echo values in the error message (secrets)', () => {
    try {
      validateEnv({ ...base, DATABASE_PORT: 'secret-value' });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as Error).message).toMatch(/DATABASE_PORT/);
      expect((e as Error).message).not.toContain('secret-value');
    }
  });
});

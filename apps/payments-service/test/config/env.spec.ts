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
});

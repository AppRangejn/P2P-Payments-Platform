import { JwtService } from '@nestjs/jwt';
import { createHmac, randomUUID } from 'crypto';
import { ACCESS_TOKEN } from '../../src/auth/token-keys';
import { generateTestKeyPair } from '../support/keys';
import { api, createTestApp, registerUser, TestApp } from './helpers';

/**
 * ADR 0005: only ES256 access tokens signed by ledger's key, with the right
 * issuer, audience, subject and expiry, open the public API. Each case below
 * is a token an attacker (or a confused service) could produce.
 */
describe('Access token verification (integration)', () => {
  let t: TestApp;
  const jwt = new JwtService();

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t?.app.close();
  });

  const base64url = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = () => Math.floor(Date.now() / 1000);

  /** Valid claims; an override of `undefined` removes the claim. */
  function claims(overrides: Record<string, unknown> = {}) {
    const all: Record<string, unknown> = {
      sub: randomUUID(),
      email: 'x@example.com',
      role: 'admin',
      iss: ACCESS_TOKEN.issuer,
      aud: ACCESS_TOKEN.audience,
      iat: now(),
      exp: now() + 600,
      ...overrides,
    };
    for (const key of Object.keys(all)) {
      if (all[key] === undefined) delete all[key];
    }
    return all;
  }

  function signWithLedgerKey(
    payload: Record<string, unknown>,
    kid = t.keys.access.kid,
  ): string {
    return jwt.sign(payload, {
      privateKey: t.keys.access.privateKey,
      algorithm: 'ES256',
      keyid: kid,
    });
  }

  async function status(token: string): Promise<number> {
    return (await api(t.baseUrl, 'GET', '/wallets', token)).status;
  }

  it('accepts a token issued by login', async () => {
    const token = await registerUser(t.baseUrl);
    expect(await status(token)).toBe(200);
  });

  it('accepts a hand-signed token with every required claim (control case)', async () => {
    expect(await status(signWithLedgerKey(claims()))).toBe(200);
  });

  it('rejects alg "none"', async () => {
    const token = `${base64url({ alg: 'none', typ: 'JWT', kid: t.keys.access.kid })}.${base64url(claims())}.`;
    expect(await status(token)).toBe(401);
  });

  it('rejects HS256 signed with the public key as the secret (alg confusion)', async () => {
    const header = base64url({
      alg: 'HS256',
      typ: 'JWT',
      kid: t.keys.access.kid,
    });
    const body = base64url(claims());
    const signature = createHmac('sha256', t.keys.access.publicPem)
      .update(`${header}.${body}`)
      .digest('base64url');
    expect(await status(`${header}.${body}.${signature}`)).toBe(401);
  });

  it('rejects a token signed by a foreign key, even with our kid', async () => {
    const foreign = generateTestKeyPair();
    const token = jwt.sign(claims(), {
      privateKey: foreign.privateKey,
      algorithm: 'ES256',
      keyid: t.keys.access.kid,
    });
    expect(await status(token)).toBe(401);
  });

  it('rejects a service token (payments key) on the public API', async () => {
    const token = jwt.sign(claims(), {
      privateKey: t.keys.service.privateKey,
      algorithm: 'ES256',
      keyid: t.keys.service.kid,
    });
    expect(await status(token)).toBe(401);
  });

  it.each([
    ['unknown kid', () => signWithLedgerKey(claims(), 'unknown-kid')],
    [
      'wrong issuer',
      () => signWithLedgerKey(claims({ iss: 'payments-service' })),
    ],
    [
      'wrong audience',
      () => signWithLedgerKey(claims({ aud: 'ledger-internal' })),
    ],
    ['expired', () => signWithLedgerKey(claims({ exp: now() - 5 }))],
    ['no exp', () => signWithLedgerKey(claims({ exp: undefined }))],
    ['no sub', () => signWithLedgerKey(claims({ sub: undefined }))],
  ])('rejects a token with %s', async (_name, make) => {
    expect(await status(make())).toBe(401);
  });

  it('rejects a starter-style HS256 token signed with the old dev secret', async () => {
    const token = jwt.sign(claims(), {
      secret: 'change-me-access',
      algorithm: 'HS256',
    });
    expect(await status(token)).toBe(401);
  });
});

import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UnauthorizedException } from '@nestjs/common';
import { generateKeyPairSync, KeyObject } from 'crypto';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JwtStrategy } from '../../src/auth/jwt.strategy';
import { KeyConfigError, keyId, parsePrivateKey } from '../../src/auth/keys';
import { ServiceTokenSigner } from '../../src/auth/service-token-signer';
import {
  SERVICE_TOKEN,
  TokenKeyMaterial,
  tokenKeysFromConfig,
} from '../../src/auth/token-keys';

const USER = '3f2b8c1e-6a0d-4d57-9b0e-1c2d3e4f5a6b';

function ecPair() {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
}

function material(): { keys: TokenKeyMaterial; publicKey: KeyObject } {
  const { privateKey } = ecPair();
  const serviceSigning = parsePrivateKey(
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    'test',
  );
  const access = ecPair();
  return {
    keys: {
      serviceSigning,
      accessPublicKeys: new Map([[keyId(access.publicKey), access.publicKey]]),
    },
    publicKey: serviceSigning.publicKey,
  };
}

describe('ServiceTokenSigner', () => {
  const { keys, publicKey } = material();
  const signer = new ServiceTokenSigner(keys);
  const verify = new JwtService();

  it('mints a token ledger accepts: pinned alg/iss/aud/sub, act.sub, short TTL, kid', () => {
    const token = signer.sign(USER);
    const claims = verify.verify<{
      act: { sub: string };
      iat: number;
      exp: number;
      jti: string;
    }>(token, {
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      algorithms: [SERVICE_TOKEN.algorithm],
      issuer: SERVICE_TOKEN.issuer,
      audience: SERVICE_TOKEN.audience,
      subject: SERVICE_TOKEN.subject,
    });
    expect(claims.act.sub).toBe(USER);
    expect(claims.exp - claims.iat).toBe(SERVICE_TOKEN.ttlSeconds);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(300);
    expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);
    const header = verify.decode<{ header: { kid: string; alg: string } }>(
      token,
      { complete: true },
    ).header;
    expect(header.alg).toBe('ES256');
    expect(header.kid).toBe(keys.serviceSigning.kid);
  });

  it('a token signed for one user cannot be verified with another key', () => {
    const other = ecPair().publicKey;
    expect(() =>
      verify.verify(signer.sign(USER), {
        publicKey: other.export({ type: 'spki', format: 'pem' }).toString(),
        algorithms: ['ES256'],
      }),
    ).toThrow();
  });

  it('every token has its own jti', () => {
    const jti = (t: string) => verify.decode<{ jti: string }>(t).jti;
    expect(jti(signer.sign(USER))).not.toBe(jti(signer.sign(USER)));
  });
});

describe('JwtStrategy.validate', () => {
  const strategy = new JwtStrategy(material().keys);
  const exp = Math.floor(Date.now() / 1000) + 60;

  it('accepts a UUID subject with exp and role, normalised to lower case', () => {
    expect(
      strategy.validate({ sub: USER.toUpperCase(), role: 'user', exp }),
    ).toEqual({ userId: USER, role: 'user' });
  });

  it.each([
    ['no exp', { sub: USER, role: 'user' }],
    ['no role', { sub: USER, exp }],
    ['no sub', { role: 'user', exp }],
    ['a non-UUID sub', { sub: "1' OR '1'='1", role: 'user', exp }],
    ['a numeric sub', { sub: 42, role: 'user', exp }],
  ])('rejects a token with %s', (_name, payload) => {
    expect(() => strategy.validate(payload)).toThrow(UnauthorizedException);
  });
});

describe('tokenKeysFromConfig', () => {
  function files() {
    const dir = mkdtempSync(join(tmpdir(), 'payments-keys-'));
    const service = ecPair();
    const access = ecPair();
    const write = (name: string, key: KeyObject, type: 'pkcs8' | 'spki') => {
      const path = join(dir, name);
      writeFileSync(path, key.export({ type, format: 'pem' }));
      return path;
    };
    return {
      servicePriv: write('service.key', service.privateKey, 'pkcs8'),
      servicePub: write('service.pub', service.publicKey, 'spki'),
      accessPub: write('access.pub', access.publicKey, 'spki'),
      dir,
    };
  }

  const config = (values: Record<string, string>) =>
    ({
      getOrThrow: (k: string) => {
        if (!(k in values)) throw new Error(`missing ${k}`);
        return values[k];
      },
    }) as unknown as ConfigService;

  it('loads the signing key and the access public keys', () => {
    const f = files();
    const keys = tokenKeysFromConfig(
      config({
        SERVICE_TOKEN_PRIVATE_KEY_FILE: f.servicePriv,
        JWT_ACCESS_PUBLIC_KEY_FILES: f.accessPub,
      }),
    );
    expect(keys.accessPublicKeys.size).toBe(1);
    expect(keys.serviceSigning.kid).toHaveLength(43);
  });

  it('refuses to start when the service key is also an access key', () => {
    const f = files();
    expect(() =>
      tokenKeysFromConfig(
        config({
          SERVICE_TOKEN_PRIVATE_KEY_FILE: f.servicePriv,
          JWT_ACCESS_PUBLIC_KEY_FILES: f.servicePub,
        }),
      ),
    ).toThrow(KeyConfigError);
  });

  it('refuses a private key where a public one is expected, naming the file only', () => {
    const f = files();
    expect.assertions(2);
    try {
      tokenKeysFromConfig(
        config({
          SERVICE_TOKEN_PRIVATE_KEY_FILE: f.servicePriv,
          JWT_ACCESS_PUBLIC_KEY_FILES: f.servicePriv,
        }),
      );
    } catch (e) {
      expect(e).toBeInstanceOf(KeyConfigError);
      expect((e as Error).message).not.toContain('BEGIN');
    }
  });
});

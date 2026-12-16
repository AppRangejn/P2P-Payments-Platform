import { KeyObject, generateKeyPairSync, randomBytes } from 'crypto';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { TokenKeyMaterial } from '../../src/auth/token-keys';
import { keyId, parsePrivateKey } from '../../src/auth/keys';

/**
 * Throwaway ES256 keys for tests, generated in memory per run. Nothing is
 * committed, and tests never touch the keys of a running stack.
 */
export interface TestKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  kid: string;
  privatePem: string;
  publicPem: string;
}

export function generateTestKeyPair(
  curve: 'prime256v1' | 'secp384r1' = 'prime256v1',
): TestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: curve,
  });
  return {
    privateKey,
    publicKey,
    kid: curve === 'prime256v1' ? keyId(publicKey) : 'not-p256',
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

export interface TestKeys {
  access: TestKeyPair;
  /** Stands in for payments-service, which signs service tokens. */
  service: TestKeyPair;
  /** Env entries pointing at temp files with the keys above. */
  env: Record<string, string>;
}

/** Writes fresh keys to a private temp dir and returns the env to use them. */
export function writeTestKeys(): TestKeys {
  const access = generateTestKeyPair();
  const service = generateTestKeyPair();
  const dir = mkdtempSync(join(tmpdir(), 'ledger-keys-'));
  const file = (name: string, content: string) => {
    const path = join(dir, name);
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  };
  return {
    access,
    service,
    env: {
      JWT_ACCESS_PRIVATE_KEY_FILE: file('access.key', access.privatePem),
      JWT_ACCESS_PUBLIC_KEY_FILES: '',
      SERVICE_TOKEN_PUBLIC_KEY_FILES: file('service.pub', service.publicPem),
      JWT_REFRESH_SECRET_FILE: file(
        'refresh.secret',
        `${randomBytes(32).toString('base64url')}\n`,
      ),
      JWT_ACCESS_TTL: '15m',
      JWT_REFRESH_TTL: '7d',
    },
  };
}

/** In-memory key material for unit tests (no files). */
export function testKeyMaterial(
  access = generateTestKeyPair(),
  service = generateTestKeyPair(),
): TokenKeyMaterial {
  const signing = parsePrivateKey(access.privatePem, 'test');
  return {
    signing,
    accessPublicKeys: new Map([[signing.kid, signing.publicKey]]),
    servicePublicKeys: new Map([[service.kid, service.publicKey]]),
    refreshSecret: 'test-refresh-secret-of-at-least-32-chars',
    accessTtl: '15m',
    refreshTtl: '7d',
  };
}

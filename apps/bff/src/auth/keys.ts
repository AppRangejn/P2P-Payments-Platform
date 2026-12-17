import {
  KeyObject,
  createHash,
  createPrivateKey,
  createPublicKey,
} from 'crypto';
import { readFileSync } from 'fs';

/**
 * Public-key loading for ES256 user access tokens (ADR 0005). This service
 * only VERIFIES tokens issued by ledger-service; it never holds a private
 * key. Checked at startup so a missing or wrong-curve key stops the process
 * with an error that names the file, never its contents.
 * Mirrors payments-service/src/auth/keys.ts (verification half only).
 */
export const TOKEN_ALGORITHM = 'ES256' as const;
const CURVE = 'prime256v1';

export class KeyConfigError extends Error {}

/** kid → public key; several entries allow key rotation. */
export type PublicKeySet = ReadonlyMap<string, KeyObject>;

/** RFC 7638 JWK thumbprint (SHA-256, base64url): a stable, public key id. */
export function keyId(publicKey: KeyObject): string {
  const jwk = publicKey.export({ format: 'jwk' });
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
  return createHash('sha256').update(canonical).digest('base64url');
}

export function parsePublicKey(pem: string, label: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch {
    throw new KeyConfigError(`${label}: not a valid PEM public key`);
  }
  // createPublicKey also accepts a private key PEM; a verifier must never be
  // handed private material by mistake.
  if (/PRIVATE KEY/.test(pem)) {
    throw new KeyConfigError(
      `${label}: expected a public key, got a private key`,
    );
  }
  if (
    key.asymmetricKeyType !== 'ec' ||
    key.asymmetricKeyDetails?.namedCurve !== CURVE
  ) {
    throw new KeyConfigError(`${label}: key must be an EC P-256 key`);
  }
  return key;
}

/** Comma-separated file list; empty entries are ignored. */
export function splitPaths(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export function loadPublicKeys(
  paths: readonly string[],
  label: string,
): PublicKeySet {
  const keys = new Map<string, KeyObject>();
  for (const path of paths) {
    let pem: string;
    try {
      pem = readFileSync(path, 'utf8');
    } catch {
      throw new KeyConfigError(`${label}: cannot read key file ${path}`);
    }
    const key = parsePublicKey(pem, `${label} (${path})`);
    keys.set(keyId(key), key);
  }
  if (keys.size === 0) {
    throw new KeyConfigError(`${label}: at least one public key is required`);
  }
  return keys;
}

export interface SigningKey {
  kid: string;
  privateKey: KeyObject;
}

/**
 * The BFF's own ticket-signing key (ADR 0011), a separate key from ledger's
 * access-token key. Checked at startup like the public keys: a missing or
 * wrong-curve key stops the process with an error that names the file.
 */
export function loadSigningKey(path: string, label: string): SigningKey {
  let pem: string;
  try {
    pem = readFileSync(path, 'utf8');
  } catch {
    throw new KeyConfigError(`${label}: cannot read key file ${path}`);
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    throw new KeyConfigError(`${label}: not a valid PEM private key`);
  }
  if (
    privateKey.asymmetricKeyType !== 'ec' ||
    privateKey.asymmetricKeyDetails?.namedCurve !== CURVE
  ) {
    throw new KeyConfigError(`${label}: key must be an EC P-256 key`);
  }
  return { kid: keyId(createPublicKey(privateKey)), privateKey };
}

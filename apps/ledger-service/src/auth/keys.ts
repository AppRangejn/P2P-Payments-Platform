import {
  KeyObject,
  createHash,
  createPrivateKey,
  createPublicKey,
} from 'crypto';
import { readFileSync } from 'fs';

/**
 * Key material for asymmetric JWTs (ES256 / P-256).
 *
 * Keys are PEM files mounted read-only into the container (see the
 * `auth-keys-init` compose service). Everything is checked at startup so a
 * missing, wrong-curve or mismatched key stops the process with an error that
 * names the file, never its contents.
 */
export const TOKEN_ALGORITHM = 'ES256' as const;
const CURVE = 'prime256v1';

export class KeyConfigError extends Error {}

export interface SigningKey {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
}

/** kid → public key; several entries allow key rotation. */
export type PublicKeySet = ReadonlyMap<string, KeyObject>;

function readKeyFile(path: string, label: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new KeyConfigError(`${label}: cannot read key file ${path}`);
  }
}

function assertP256(key: KeyObject, label: string): void {
  if (
    key.asymmetricKeyType !== 'ec' ||
    key.asymmetricKeyDetails?.namedCurve !== CURVE
  ) {
    throw new KeyConfigError(`${label}: key must be an EC P-256 key`);
  }
}

/** RFC 7638 JWK thumbprint (SHA-256, base64url): a stable, public key id. */
export function keyId(publicKey: KeyObject): string {
  const jwk = publicKey.export({ format: 'jwk' });
  // Required members only, in lexicographic order (RFC 7638 §3.2).
  const canonical = JSON.stringify({
    crv: jwk.crv,
    kty: jwk.kty,
    x: jwk.x,
    y: jwk.y,
  });
  return createHash('sha256').update(canonical).digest('base64url');
}

export function parsePrivateKey(pem: string, label: string): SigningKey {
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    throw new KeyConfigError(`${label}: not a valid PEM private key`);
  }
  assertP256(privateKey, label);
  const publicKey = createPublicKey(privateKey);
  return { kid: keyId(publicKey), privateKey, publicKey };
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
  assertP256(key, label);
  return key;
}

export function loadSigningKey(path: string, label: string): SigningKey {
  return parsePrivateKey(readKeyFile(path, label), label);
}

/** Comma-separated file list → kid map. Empty entries are ignored. */
export function splitPaths(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export function loadPublicKeys(
  paths: readonly string[],
  label: string,
  extra: readonly KeyObject[] = [],
): PublicKeySet {
  const keys = new Map<string, KeyObject>();
  for (const key of extra) keys.set(keyId(key), key);
  for (const path of paths) {
    const key = parsePublicKey(readKeyFile(path, label), `${label} (${path})`);
    keys.set(keyId(key), key);
  }
  if (keys.size === 0) {
    throw new KeyConfigError(`${label}: at least one public key is required`);
  }
  return keys;
}

/** Minimum length of a symmetric secret read from a file. */
export const MIN_SECRET_LENGTH = 32;

/**
 * Reads a symmetric secret from a file (mounted like the keys, so it never
 * appears in env or `docker inspect`). Trailing newline is ignored.
 */
export function loadSecretFile(path: string, label: string): string {
  const secret = readKeyFile(path, label).trim();
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new KeyConfigError(
      `${label}: secret must be at least ${MIN_SECRET_LENGTH} characters`,
    );
  }
  return secret;
}

/**
 * Keys of different token kinds must never overlap: if payments' service
 * key were also accepted for access tokens (an easy slip during rotation),
 * payments could mint user tokens for anyone.
 */
export function assertDisjoint(
  a: PublicKeySet,
  b: PublicKeySet,
  label: string,
): void {
  for (const kid of a.keys()) {
    if (b.has(kid)) {
      throw new KeyConfigError(`${label}: the same key is configured twice`);
    }
  }
}

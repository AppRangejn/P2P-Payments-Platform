import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  PublicKeySet,
  SigningKey,
  assertDisjoint,
  loadPublicKeys,
  loadSecretFile,
  loadSigningKey,
  splitPaths,
} from './keys';

/**
 * Token profiles (ADR 0005). Each verifier pins algorithm, issuer and
 * audience, so one kind of token can never be accepted as another and the
 * `alg: none` / HS256-with-public-key confusion attacks fail.
 */
export const ACCESS_TOKEN = {
  algorithm: 'ES256',
  issuer: 'ledger-service',
  audience: 'p2p-api',
} as const;

export const REFRESH_TOKEN = {
  algorithm: 'HS256',
  issuer: 'ledger-service',
  audience: 'ledger-refresh',
} as const;

export const SERVICE_TOKEN = {
  algorithm: 'ES256',
  issuer: 'payments-service',
  audience: 'ledger-internal',
  subject: 'service:payments',
  /** Upper bound on `exp - iat`: a leaked service token is useful only briefly. */
  maxLifetimeSeconds: 300,
} as const;

export interface TokenKeyMaterial {
  signing: SigningKey;
  /** Includes the signing key's public half plus any rotation keys. */
  accessPublicKeys: PublicKeySet;
  /** Keys payments-service signs service tokens with. */
  servicePublicKeys: PublicKeySet;
  refreshSecret: string;
  accessTtl: string;
  refreshTtl: string;
}

const decoder = new JwtService();

/** Injection token for the loaded key material. */
export const TOKEN_KEYS = Symbol('TOKEN_KEYS');

export function tokenKeysFromConfig(config: ConfigService): TokenKeyMaterial {
  const signing = loadSigningKey(
    config.getOrThrow<string>('JWT_ACCESS_PRIVATE_KEY_FILE'),
    'JWT_ACCESS_PRIVATE_KEY_FILE',
  );
  const accessPublicKeys = loadPublicKeys(
    splitPaths(config.get<string>('JWT_ACCESS_PUBLIC_KEY_FILES')),
    'JWT_ACCESS_PUBLIC_KEY_FILES',
    [signing.publicKey],
  );
  const servicePublicKeys = loadPublicKeys(
    splitPaths(config.getOrThrow<string>('SERVICE_TOKEN_PUBLIC_KEY_FILES')),
    'SERVICE_TOKEN_PUBLIC_KEY_FILES',
  );
  assertDisjoint(
    accessPublicKeys,
    servicePublicKeys,
    'JWT_ACCESS_PUBLIC_KEY_FILES / SERVICE_TOKEN_PUBLIC_KEY_FILES',
  );
  return {
    signing,
    accessPublicKeys,
    servicePublicKeys,
    refreshSecret: loadSecretFile(
      config.getOrThrow<string>('JWT_REFRESH_SECRET_FILE'),
      'JWT_REFRESH_SECRET_FILE',
    ),
    accessTtl: config.getOrThrow<string>('JWT_ACCESS_TTL'),
    refreshTtl: config.getOrThrow<string>('JWT_REFRESH_TTL'),
  };
}

/**
 * Reads the `kid` header without verifying anything. The header is used only
 * to pick a key; the algorithm is pinned by the verifier, never taken from it.
 */
export function tokenKid(rawToken: string): string | undefined {
  try {
    const kid = decoder.decode<{ header?: { kid?: unknown } } | null>(
      rawToken,
      { complete: true },
    )?.header?.kid;
    return typeof kid === 'string' ? kid : undefined;
  } catch {
    return undefined;
  }
}

/** kid → SPKI PEM, computed once (jsonwebtoken takes PEM strings). */
export function publicKeyPems(keys: PublicKeySet): ReadonlyMap<string, string> {
  return new Map(
    [...keys].map(([kid, key]) => [
      kid,
      key.export({ type: 'spki', format: 'pem' }).toString(),
    ]),
  );
}

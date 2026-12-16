import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  PublicKeySet,
  SigningKey,
  assertDisjoint,
  loadPublicKeys,
  loadSigningKey,
  splitPaths,
} from './keys';

/**
 * Token profiles (ADR 0005). payments-service only VERIFIES user access
 * tokens (public key, issued by ledger) and SIGNS its own service tokens for
 * ledger's internal API. It never holds a key that can mint user tokens.
 * Mirrors ledger-service/src/auth/token-keys.ts; keep the constants equal.
 */
export const ACCESS_TOKEN = {
  algorithm: 'ES256',
  issuer: 'ledger-service',
  audience: 'p2p-api',
} as const;

export const SERVICE_TOKEN = {
  algorithm: 'ES256',
  issuer: 'payments-service',
  audience: 'ledger-internal',
  subject: 'service:payments',
  /** Short on purpose; ledger refuses anything above 300 s. */
  ttlSeconds: 60,
} as const;

export interface TokenKeyMaterial {
  accessPublicKeys: PublicKeySet;
  serviceSigning: SigningKey;
}

/** Injection token for the loaded key material. */
export const TOKEN_KEYS = Symbol('TOKEN_KEYS');

export function tokenKeysFromConfig(config: ConfigService): TokenKeyMaterial {
  const serviceSigning = loadSigningKey(
    config.getOrThrow<string>('SERVICE_TOKEN_PRIVATE_KEY_FILE'),
    'SERVICE_TOKEN_PRIVATE_KEY_FILE',
  );
  const accessPublicKeys = loadPublicKeys(
    splitPaths(config.getOrThrow<string>('JWT_ACCESS_PUBLIC_KEY_FILES')),
    'JWT_ACCESS_PUBLIC_KEY_FILES',
  );
  // If the service key were also accepted for access tokens (an easy slip
  // while rotating), payments could mint user tokens for anyone.
  assertDisjoint(
    accessPublicKeys,
    new Map([[serviceSigning.kid, serviceSigning.publicKey]]),
    'JWT_ACCESS_PUBLIC_KEY_FILES / SERVICE_TOKEN_PRIVATE_KEY_FILE',
  );
  return { accessPublicKeys, serviceSigning };
}

const decoder = new JwtService();

/**
 * Reads the `kid` header without verifying anything. It only picks the key;
 * the algorithm is pinned by the verifier, never taken from the token.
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

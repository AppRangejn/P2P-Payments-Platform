import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  PublicKeySet,
  TOKEN_ALGORITHM,
  loadPublicKeys,
  splitPaths,
} from './keys';

/**
 * Token profile (ADR 0005); keep equal to ledger-service/src/auth/token-keys.ts.
 * Algorithm, issuer and audience are pinned here, never taken from the token.
 */
export const ACCESS_TOKEN = {
  algorithm: TOKEN_ALGORITHM,
  issuer: 'ledger-service',
  audience: 'p2p-api',
} as const;

/** Injection token for the loaded public keys. */
export const ACCESS_KEYS = Symbol('ACCESS_KEYS');

export function accessKeysFromConfig(config: ConfigService): PublicKeySet {
  return loadPublicKeys(
    splitPaths(config.getOrThrow<string>('JWT_ACCESS_PUBLIC_KEY_FILES')),
    'JWT_ACCESS_PUBLIC_KEY_FILES',
  );
}

/** The authenticated caller; the only source of "who is the owner". */
export interface AuthUser {
  userId: string;
  role: string;
  /** Token expiry, epoch seconds (long-lived sockets are closed at this time). */
  exp: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Verifies user access tokens signed by ledger (ES256, public key only). One
 * implementation serves both the REST guard and the WebSocket handshake, so
 * the two entry points can never disagree on what a valid token is.
 */
@Injectable()
export class AccessTokenVerifier {
  private readonly jwt = new JwtService();
  private readonly pems: ReadonlyMap<string, string>;

  constructor(@Inject(ACCESS_KEYS) keys: PublicKeySet) {
    this.pems = new Map(
      [...keys].map(([kid, key]) => [
        kid,
        key.export({ type: 'spki', format: 'pem' }).toString(),
      ]),
    );
  }

  /** Returns the caller or throws UnauthorizedException (no detail leaked). */
  verify(rawToken: string): AuthUser {
    const kid = this.kidOf(rawToken);
    const pem = kid === undefined ? undefined : this.pems.get(kid);
    if (pem === undefined) throw new UnauthorizedException();
    let payload: { sub?: unknown; role?: unknown; exp?: unknown };
    try {
      payload = this.jwt.verify(rawToken, {
        publicKey: pem,
        algorithms: [ACCESS_TOKEN.algorithm],
        issuer: ACCESS_TOKEN.issuer,
        audience: ACCESS_TOKEN.audience,
      });
    } catch {
      throw new UnauthorizedException();
    }
    // jsonwebtoken checks `exp` only when present: require it. A non-UUID
    // subject can never own anything, so it is refused up front.
    if (
      typeof payload.sub !== 'string' ||
      !UUID.test(payload.sub) ||
      typeof payload.exp !== 'number' ||
      typeof payload.role !== 'string'
    ) {
      throw new UnauthorizedException();
    }
    return {
      userId: payload.sub.toLowerCase(),
      role: payload.role,
      exp: payload.exp,
    };
  }

  /** Reads the `kid` header without verifying anything: it only picks the key. */
  private kidOf(rawToken: string): string | undefined {
    try {
      const kid = this.jwt.decode<{ header?: { kid?: unknown } } | null>(
        rawToken,
        { complete: true },
      )?.header?.kid;
      return typeof kid === 'string' ? kid : undefined;
    } catch {
      return undefined;
    }
  }
}

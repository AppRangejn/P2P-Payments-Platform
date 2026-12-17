import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import {
  ACCESS_TOKEN,
  TOKEN_KEYS,
  TokenKeyMaterial,
  publicKeyPems,
  tokenKid,
} from './token-keys';

/** The authenticated caller; the only source of "who is the owner". */
export interface AuthUser {
  userId: string;
  role: string;
  /** Verified `email` claim; absent in tokens that do not carry it. */
  email?: string;
}

interface JwtPayload {
  sub?: unknown;
  role?: unknown;
  email?: unknown;
  exp?: unknown;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Verifies user access tokens signed by ledger (ES256, public key only).
 * Algorithm, issuer and audience are pinned; the key is picked by `kid`
 * among the configured public keys (an unknown kid is a 401).
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(@Inject(TOKEN_KEYS) keys: TokenKeyMaterial) {
    const pems = publicKeyPems(keys.accessPublicKeys);
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      algorithms: [ACCESS_TOKEN.algorithm],
      issuer: ACCESS_TOKEN.issuer,
      audience: ACCESS_TOKEN.audience,
      secretOrKeyProvider: (
        _req: unknown,
        rawToken: string,
        done: (err: Error | null, key?: string | Buffer) => void,
      ) => {
        const kid = tokenKid(rawToken);
        const pem = kid === undefined ? undefined : pems.get(kid);
        if (pem === undefined) return done(new UnauthorizedException());
        done(null, pem);
      },
    });
  }

  validate(payload: JwtPayload): AuthUser {
    // jsonwebtoken checks `exp` only when present: require it explicitly. A
    // non-UUID subject can never own anything, so it is refused up front.
    if (
      typeof payload.sub !== 'string' ||
      !UUID.test(payload.sub) ||
      typeof payload.exp !== 'number' ||
      typeof payload.role !== 'string'
    ) {
      throw new UnauthorizedException();
    }
    const email =
      typeof payload.email === 'string' &&
      payload.email.length > 0 &&
      payload.email.length <= 254
        ? payload.email
        : undefined;
    return { userId: payload.sub.toLowerCase(), role: payload.role, email };
  }
}

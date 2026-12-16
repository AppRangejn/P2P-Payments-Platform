import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import {
  ACCESS_TOKEN,
  TOKEN_KEYS,
  TokenKeyMaterial,
  publicKeyPems,
  tokenKid,
} from '../token-keys';

export interface JwtPayload {
  sub: string;
  email: string;
  role: string;
  exp?: number;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(@Inject(TOKEN_KEYS) keys: TokenKeyMaterial) {
    const pems = publicKeyPems(keys.accessPublicKeys);
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      // ES256 only, from ledger only, for the public API only (ADR 0005).
      // The key is chosen by `kid` among the configured public keys, so
      // rotation works; an unknown kid fails authentication (401).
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

  async validate(payload: JwtPayload) {
    // jsonwebtoken only checks `exp` when present: require it explicitly.
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.exp !== 'number' ||
      typeof payload.role !== 'string'
    ) {
      throw new UnauthorizedException();
    }
    return { userId: payload.sub, email: payload.email, role: payload.role };
  }
}

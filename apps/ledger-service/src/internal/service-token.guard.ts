import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import {
  publicKeyPems,
  SERVICE_TOKEN,
  TOKEN_KEYS,
  TokenKeyMaterial,
  tokenKid,
} from '../auth/token-keys';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Tolerated clock skew between services for `iat`. */
const MAX_CLOCK_SKEW_SECONDS = 30;

/** Who is calling the internal API and for which user. */
export interface ServiceActor {
  service: 'payments-service';
  userId: string;
}

export type InternalRequest = Request & { actor: ServiceActor };

interface ServiceTokenClaims {
  iat?: unknown;
  exp?: unknown;
  act?: { sub?: unknown };
}

/**
 * Authenticates payments-service on `/internal/*` (ADR 0005).
 *
 * Accepts only short-lived ES256 tokens signed by payments' own key, with
 * pinned issuer, audience and subject. A user access token can never pass
 * (other key, other audience), and these tokens do not pass the public
 * JwtStrategy either. `act.sub` names the user the saga acts for; ownership
 * of accounts and holds is still checked by ledger against that user.
 * Every failure is a bare 401: no hint which check failed.
 */
@Injectable()
export class ServiceTokenGuard implements CanActivate {
  private readonly jwt = new JwtService();
  private readonly pems: ReadonlyMap<string, string>;

  constructor(@Inject(TOKEN_KEYS) keys: TokenKeyMaterial) {
    this.pems = publicKeyPems(keys.servicePublicKeys);
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<InternalRequest>();
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw new UnauthorizedException();
    }
    const token = header.slice('Bearer '.length);
    const kid = tokenKid(token);
    const pem = kid === undefined ? undefined : this.pems.get(kid);
    if (pem === undefined) throw new UnauthorizedException();

    let claims: ServiceTokenClaims;
    try {
      claims = this.jwt.verify<ServiceTokenClaims & object>(token, {
        publicKey: pem,
        algorithms: [SERVICE_TOKEN.algorithm],
        issuer: SERVICE_TOKEN.issuer,
        audience: SERVICE_TOKEN.audience,
        subject: SERVICE_TOKEN.subject,
      });
    } catch {
      throw new UnauthorizedException();
    }

    const { iat, exp } = claims;
    const now = Math.floor(Date.now() / 1000);
    const userId = claims.act?.sub;
    if (
      typeof iat !== 'number' ||
      typeof exp !== 'number' ||
      // Bounded lifetime: the signer cannot mint long-lived tokens, also not
      // by dating `iat` into the future.
      exp - iat > SERVICE_TOKEN.maxLifetimeSeconds ||
      exp <= iat ||
      iat > now + MAX_CLOCK_SKEW_SECONDS ||
      typeof userId !== 'string' ||
      !UUID.test(userId)
    ) {
      throw new UnauthorizedException();
    }
    req.actor = { service: SERVICE_TOKEN.issuer, userId: userId.toLowerCase() };
    return true;
  }
}

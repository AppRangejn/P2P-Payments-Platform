import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { AccessTokenVerifier, AuthUser } from './access-token.verifier';
import { ACCESS_COOKIE, parseCookies } from './cookies';

export interface SessionRequest extends Request {
  user: AuthUser;
  /** The verified access token, forwarded downstream as the caller's identity. */
  accessToken: string;
}

/**
 * Session = the access-token cookie. The token is verified locally (ES256,
 * public key); the verified subject becomes `req.user`, and the SAME token is
 * forwarded to the services, which verify and authorise again (ownership is
 * enforced server-side in every service, invariant 8). The BFF never accepts
 * a user id from the client.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly verifier: AccessTokenVerifier) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<SessionRequest>();
    const token = parseCookies(req.headers.cookie)[ACCESS_COOKIE];
    if (!token) throw new UnauthorizedException();
    req.user = this.verifier.verify(token);
    req.accessToken = token;
    return true;
  }
}

/**
 * Admin-only routes (ADR 0011). Runs AFTER SessionGuard: the role comes from
 * the verified token, never from the client. Ledger checks the role again for
 * its own admin endpoints; the Jaeger-backed routes rely on this guard alone.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<SessionRequest>();
    if (req.user?.role !== 'admin') throw new ForbiddenException();
    return true;
  }
}

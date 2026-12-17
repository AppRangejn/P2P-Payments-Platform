import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { AccessTokenVerifier, AuthUser } from './access-token.verifier';

export interface AuthenticatedRequest extends Request {
  user: AuthUser;
}

/** `Authorization: Bearer <access token>` → `req.user` (REST endpoints). */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly verifier: AccessTokenVerifier) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = req.headers.authorization;
    const match =
      typeof header === 'string' ? /^Bearer (\S+)$/.exec(header) : null;
    if (!match) throw new UnauthorizedException();
    req.user = this.verifier.verify(match[1]);
    return true;
  }
}

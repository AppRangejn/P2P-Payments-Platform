import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

/**
 * Admin-only routes (spec §4.2 Admin, security rules). Runs after
 * JwtAuthGuard: the role comes from the signed access token, never from the
 * request body or query. A role change takes effect when the access token is
 * renewed (at most one access TTL, 15 min by default).
 */
@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ user?: { role?: string } }>();
    if (req.user?.role !== 'admin') throw new ForbiddenException();
    return true;
  }
}

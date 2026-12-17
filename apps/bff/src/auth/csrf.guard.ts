import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const CSRF_HEADER = 'x-requested-with';
export const CSRF_VALUE = 'bff';

/**
 * CSRF defence in depth (ADR 0010), global guard. Cookies are SameSite=Strict
 * already; on top of that every state-changing request must
 *   1. carry `X-Requested-With: bff` (a custom header cannot be added by a
 *      cross-site form or simple request, and a cross-site fetch needs a CORS
 *      preflight that the origin allow-list refuses), and
 *   2. if it has an `Origin`, that origin must be in CORS_ORIGINS.
 * Requests without Origin (curl, server-side) still need the header.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly origins: ReadonlySet<string>;

  constructor(config: ConfigService) {
    this.origins = new Set(
      config
        .getOrThrow<string>('CORS_ORIGINS')
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    );
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    if (SAFE_METHODS.has(req.method)) return true;
    const origin = req.headers.origin;
    if (origin !== undefined && !this.origins.has(origin)) {
      throw new ForbiddenException('Origin not allowed');
    }
    if (req.headers[CSRF_HEADER] !== CSRF_VALUE) {
      throw new ForbiddenException('Missing X-Requested-With header');
    }
    return true;
  }
}

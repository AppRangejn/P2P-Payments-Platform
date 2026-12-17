import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/**
 * Responses carry session data and money: never cacheable by browsers or
 * proxies, and never sniffed into another content type. (The API returns JSON
 * only, so no CSP is needed here; the frontend sets its own.)
 */
@Injectable()
export class SecurityHeadersMiddleware implements NestMiddleware {
  use(_req: Request, res: Response, next: NextFunction): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    next();
  }
}

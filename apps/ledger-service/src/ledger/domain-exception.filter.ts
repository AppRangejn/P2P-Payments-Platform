import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Response } from 'express';
import { DomainError, DomainErrorCode, INVARIANT_VIOLATIONS } from './domain';

/**
 * Maps ledger domain errors to HTTP. Rejections of a valid request get a
 * 4xx with a stable `error` code clients can branch on; invariant violations
 * (a bug or corrupted data) become a generic 500 and are logged, without
 * leaking internals to the client.
 *
 * INSUFFICIENT_FUNDS stays 400 to keep the starter's contract
 * (the starter's "insufficient funds" error was a 400).
 */
const STATUS: Partial<Record<DomainErrorCode, number>> = {
  INVALID_AMOUNT: HttpStatus.BAD_REQUEST,
  UNSUPPORTED_CURRENCY: HttpStatus.BAD_REQUEST,
  INVALID_ACCOUNT_KIND: HttpStatus.BAD_REQUEST,
  INVALID_HOLD_EXPIRY: HttpStatus.BAD_REQUEST,
  INSUFFICIENT_FUNDS: HttpStatus.BAD_REQUEST,
  SAME_ACCOUNT: HttpStatus.BAD_REQUEST,
  // Unknown and "not yours" look the same (no enumeration).
  ACCOUNT_NOT_FOUND: HttpStatus.NOT_FOUND,
  HOLD_NOT_FOUND: HttpStatus.NOT_FOUND,
  BALANCE_LIMIT_EXCEEDED: HttpStatus.UNPROCESSABLE_ENTITY,
  FX_AMOUNT_MISMATCH: HttpStatus.UNPROCESSABLE_ENTITY,
  CURRENCY_MISMATCH: HttpStatus.CONFLICT,
  ACCOUNT_BLOCKED: HttpStatus.CONFLICT,
  ACCOUNT_NOT_BLOCKED: HttpStatus.CONFLICT,
  HOLD_NOT_ACTIVE: HttpStatus.CONFLICT,
  HOLD_NOT_EXPIRED: HttpStatus.CONFLICT,
  HOLD_ALREADY_EXISTS: HttpStatus.CONFLICT,
  // Terminal for the saga (like HOLD_NOT_ACTIVE): release, then Failed.
  HOLD_EXPIRED: HttpStatus.CONFLICT,
  // Never a no-op for release: the money left, nothing was given back.
  HOLD_ALREADY_CAPTURED: HttpStatus.CONFLICT,
};

/**
 * HTTP response for a business rejection, or undefined for an invariant
 * violation (which must surface as a logged 500, never be stored or replayed).
 */
export function domainErrorResponse(error: DomainError):
  | {
      status: number;
      body: { statusCode: number; error: string; message: string };
    }
  | undefined {
  const status = INVARIANT_VIOLATIONS.has(error.code)
    ? undefined
    : STATUS[error.code];
  if (status === undefined) return undefined;
  return {
    status,
    body: { statusCode: status, error: error.code, message: error.message },
  };
}

@Catch(DomainError)
export class DomainExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('Ledger');

  catch(error: DomainError, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const rejection = domainErrorResponse(error);
    if (!rejection) {
      this.logger.error(
        `Ledger invariant violation ${error.code}: ${error.message}`,
      );
      res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'Internal server error',
      });
      return;
    }
    res.status(rejection.status).json(rejection.body);
  }
}

import { BadRequestException } from '@nestjs/common';
import { createHash } from 'crypto';

/**
 * `Idempotency-Key` handling at the API edge (spec §4.2, §4.3).
 *
 * Keys are scoped per caller (`user:<id>`), so one user cannot replay or
 * block another user's key. The request hash binds a key to one exact
 * request: reusing a key with a different body is rejected (422) instead of
 * silently returning a response for a different operation.
 */
const KEY_FORMAT = /^[A-Za-z0-9_.:-]{1,128}$/;

function parseHeaderToken(name: string, raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !KEY_FORMAT.test(raw)) {
    throw new BadRequestException(
      `${name} must be 1-128 characters of [A-Za-z0-9_.:-]`,
    );
  }
  return raw;
}

export function parseIdempotencyKey(raw: unknown): string | undefined {
  return parseHeaderToken('Idempotency-Key', raw);
}

/**
 * `X-Correlation-Id` ties every event of one business flow together (stored
 * in event metadata, which can never be changed later). Same strict format
 * as keys: it ends up in logs and messages. Until tracing (traceparent) is
 * wired in, a missing id is generated per command.
 */
export function parseCorrelationId(raw: unknown): string | undefined {
  return parseHeaderToken('X-Correlation-Id', raw);
}

/** Hash of the operation and its inputs exactly as received. */
export function requestHash(parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

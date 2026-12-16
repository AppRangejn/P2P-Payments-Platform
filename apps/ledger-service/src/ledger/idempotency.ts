import { BadRequestException } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';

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

/** RFC 4122 / 9562 UUID, any version, canonical 8-4-4-4-12 form. */
const UUID_FORMAT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `X-Correlation-Id` ties every event of one business flow together and is
 * stored in event metadata forever, then copied into logs and messages. Only a
 * UUID is accepted as is. Anything else (missing, too long, markup, log
 * injection attempts) is replaced by a fresh UUID instead of failing the
 * request: the header is diagnostic, so a bad value must not block a payment.
 * The effective id is echoed in the response header.
 */
export function parseCorrelationId(raw: unknown): string {
  return typeof raw === 'string' && UUID_FORMAT.test(raw)
    ? raw.toLowerCase()
    : randomUUID();
}

/** Hash of the operation and its inputs exactly as received. */
export function requestHash(parts: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

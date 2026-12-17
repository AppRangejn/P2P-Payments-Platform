import { BadRequestException } from '@nestjs/common';

/** Same shape payments and ledger accept (payments-service/src/common/idempotency.ts). */
const KEY_FORMAT = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * `Idempotency-Key` at the edge. Validated here so a malformed key fails fast
 * (400) instead of travelling to a service; the value is passed through
 * UNCHANGED, the owning service enforces the "same key, one effect" rule.
 */
export function idempotencyKeyOf(
  raw: unknown,
  required: boolean,
): string | undefined {
  if (raw === undefined) {
    if (required) {
      throw new BadRequestException('Idempotency-Key header is required');
    }
    return undefined;
  }
  if (typeof raw !== 'string' || !KEY_FORMAT.test(raw)) {
    throw new BadRequestException(
      'Idempotency-Key must be 1-128 characters of [A-Za-z0-9_.:-]',
    );
  }
  return raw;
}

import { ValidationOptions, ValidateBy } from 'class-validator';

/**
 * UTF-8 byte limit. bcrypt reads only the first 72 BYTES of a password, so a
 * character limit is not enough: 40 Cyrillic letters are 80 bytes and two
 * passwords sharing the first 36 would hash identically.
 */
export function MaxBytes(max: number, options?: ValidationOptions) {
  return ValidateBy(
    {
      name: 'maxBytes',
      constraints: [max],
      validator: {
        validate: (value: unknown) =>
          typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= max,
        defaultMessage: () => `$property must not exceed ${max} bytes (UTF-8)`,
      },
    },
    options,
  );
}

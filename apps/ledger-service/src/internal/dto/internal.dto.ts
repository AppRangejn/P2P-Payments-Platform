import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { normalizeEmail } from '../../auth/normalize-email';
import {
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Currency, SUPPORTED_CURRENCIES } from '../../ledger/domain/currencies';
import { AmountDto } from '../../wallets/dto/amount';

/**
 * Request bodies of the internal API (payments-service → ledger). Same
 * edge rules as the public API: unknown fields rejected, amounts are decimal
 * strings, ids are UUIDs. A trusted caller is not a reason to skip validation.
 */

export const RELEASE_REASONS = ['saga_compensation', 'saga_timeout'] as const;

/**
 * Field present (even as `null`) → must be valid. `@IsOptional` would let
 * `null` through, and TypeORM drops a `null`/`undefined` where-condition,
 * turning "find this user" into "find any user" (security review).
 */
const presentUnlessUndefined = ValidateIf(
  (_o: unknown, value: unknown) => value !== undefined,
);

/** Exactly one of `userId` / `email` (checked in the service). */
export class ResolveAccountDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Exactly one of userId / email',
  })
  @presentUnlessUndefined
  @IsUUID()
  userId?: string;

  @ApiPropertyOptional({ example: 'bob@example.com' })
  @presentUnlessUndefined
  @Transform(({ value }) =>
    typeof value === 'string' ? normalizeEmail(value) : value,
  )
  @IsEmail()
  @MaxLength(254)
  email?: string;

  @ApiProperty({ enum: SUPPORTED_CURRENCIES })
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;
}

export class PlaceHoldDto extends AmountDto {
  @ApiProperty({ format: 'uuid', description: 'Chosen by the caller (saga)' })
  @IsUUID()
  holdId: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  accountId: string;

  @ApiProperty({ enum: SUPPORTED_CURRENCIES })
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;

  /** Longer than the saga deadline, short enough not to freeze money long. */
  @ApiProperty({ minimum: 30, maximum: 3600 })
  @IsInt()
  @Min(30)
  @Max(3600)
  expiresInSeconds: number;

  /** Business reference, e.g. the transfer id. Stored in the event. */
  @ApiProperty({
    example: 'transfer:7f1c',
    description: 'Business reference, e.g. the transfer id',
  })
  @IsString()
  @Matches(/^[A-Za-z0-9_.:-]{1,128}$/)
  reference: string;
}

export class ReleaseHoldDto {
  @ApiProperty({ enum: RELEASE_REASONS })
  @IsIn(RELEASE_REASONS)
  reason: (typeof RELEASE_REASONS)[number];
}

export class CreditDto extends AmountDto {
  @ApiProperty({ enum: SUPPORTED_CURRENCIES })
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;
}

export class FxDto {
  /** Positive decimal string, e.g. "41.2537"; audit only. */
  @ApiProperty({ example: '41.2537' })
  @IsString()
  @Matches(/^(0|[1-9]\d{0,11})(\.\d{1,12})?$/)
  rate: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  quoteId: string;
}

export class CaptureHoldDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  toAccountId: string;

  /** Cross-currency transfers only: the converted amount for the recipient. */
  // Present (even `null`) → must be a plain object: `@ValidateNested` alone
  // lets `null` and arrays through.
  @ApiPropertyOptional({ type: () => CreditDto })
  @presentUnlessUndefined
  @IsObject()
  @ValidateNested()
  @Type(() => CreditDto)
  credit?: CreditDto;

  /** Required together with `credit`. */
  @ApiPropertyOptional({ type: () => FxDto })
  @presentUnlessUndefined
  @IsObject()
  @ValidateNested()
  @Type(() => FxDto)
  fx?: FxDto;
}

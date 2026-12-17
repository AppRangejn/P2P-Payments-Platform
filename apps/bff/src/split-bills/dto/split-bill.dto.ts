import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { SUPPORTED_CURRENCIES } from '../../common/currencies';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

const DECIMAL = /^(0|[1-9]\d*)(\.\d+)?$/;
const DECIMAL_MESSAGE =
  'amount must be a decimal string in major units, e.g. "20.00"';

/** Same cap as payments (`MAX_PARTICIPANTS`); payments stays the authority. */
export const MAX_PARTICIPANTS = 20;

export class SplitParticipantDto {
  @ApiProperty({ example: 'bob@example.com' })
  @Transform(trim)
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @ApiPropertyOptional({
    example: '33.34',
    description: 'Custom share; give it for every participant or for none',
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(DECIMAL, { message: DECIMAL_MESSAGE })
  amount?: string;
}

/**
 * Mirrors payments' body (shape checks only). The initiator is the session
 * user and is never part of the body.
 */
export class CreateSplitBillDto {
  @ApiProperty({ enum: SUPPORTED_CURRENCIES })
  @IsIn(SUPPORTED_CURRENCIES)
  currency!: string;

  @ApiPropertyOptional({
    example: '100.00',
    description: 'Required for an equal split',
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(DECIMAL, { message: DECIMAL_MESSAGE })
  total?: string;

  @ApiPropertyOptional({ maxLength: 80 })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(80)
  title?: string;

  @ApiPropertyOptional({ description: 'When unpaid shares become overdue' })
  @IsOptional()
  @IsISO8601({ strict: true })
  dueAt?: string;

  @ApiProperty({ type: [SplitParticipantDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_PARTICIPANTS)
  @ValidateNested({ each: true })
  @Type(() => SplitParticipantDto)
  participants!: SplitParticipantDto[];
}

export class PaySplitShareDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Payer wallet, in the bill currency',
  })
  @IsUUID()
  fromWalletId!: string;
}

const CURSOR = /^[0-9T:.\-Z]{10,40}\|[0-9a-f-]{36}$/i;

export class SplitListQueryDto {
  @ApiPropertyOptional({ enum: ['initiator', 'participant'] })
  @IsOptional()
  @IsIn(['initiator', 'participant'])
  role?: string;

  @ApiPropertyOptional({ description: '1-50' })
  @IsOptional()
  @Matches(/^([1-9]|[1-4]\d|50)$/, { message: 'limit must be 1-50' })
  limit?: string;

  @ApiPropertyOptional({ description: 'Opaque cursor from a previous page' })
  @IsOptional()
  @Matches(CURSOR, { message: 'invalid cursor' })
  cursor?: string;
}

/** Rebuilds the query string from VALIDATED fields only. */
export function splitListQueryString(q: SplitListQueryDto): string {
  const params = new URLSearchParams();
  for (const key of ['role', 'limit', 'cursor'] as const) {
    const v = q[key];
    if (v !== undefined) params.set(key, v);
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { SUPPORTED_CURRENCIES } from '../../common/currencies';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * Mirrors payments' request body (shape checks only: the rules that need data,
 * such as decimal places per currency, stay with payments). The owner is never
 * part of the body; it comes from the session token.
 */
export class CreateTransferDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  fromWalletId!: string;

  @ApiProperty({ example: 'bob@example.com' })
  @Transform(trim)
  @IsEmail()
  @MaxLength(254)
  toWalletIdentifier!: string;

  @ApiProperty({ example: '20.00', description: 'Decimal string, major units' })
  @IsString()
  @MaxLength(32)
  @Matches(/^(0|[1-9]\d*)(\.\d+)?$/, {
    message: 'amount must be a decimal string in major units, e.g. "20.00"',
  })
  amount!: string;

  @ApiProperty({ enum: SUPPORTED_CURRENCIES })
  @IsIn(SUPPORTED_CURRENCIES)
  currency!: string;

  @ApiPropertyOptional({ enum: SUPPORTED_CURRENCIES })
  @IsOptional()
  @IsIn(SUPPORTED_CURRENCIES)
  toCurrency?: string;
}

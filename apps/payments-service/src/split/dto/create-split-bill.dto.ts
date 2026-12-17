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
import { Currency, SUPPORTED_CURRENCIES } from '../../money/currencies';
import { MAX_PARTICIPANTS } from '../split-domain';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

const DECIMAL = /^(0|[1-9]\d*)(\.\d+)?$/;
const DECIMAL_MESSAGE =
  'amount must be a decimal string in major units, e.g. "20.00"';

export class ParticipantDto {
  /** Case is kept: ledger matches the email exactly. */
  @ApiProperty({ example: 'bob@example.com' })
  @Transform(trim)
  @IsEmail()
  @MaxLength(254)
  email: string;

  /** Custom share, major units. Give it for every participant or for none. */
  @ApiPropertyOptional({ example: '33.34', description: 'Custom share; for every participant or none' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(DECIMAL, { message: DECIMAL_MESSAGE })
  amount?: string;
}

/**
 * Body of `POST /split-bills`. The initiator is never taken from the body:
 * it is the authenticated caller. Shares must add up to the total (equal
 * split: remainder to the first participants, see `equalShares`).
 */
export class CreateSplitBillDto {
  @ApiProperty({ enum: SUPPORTED_CURRENCIES })
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;

  /** Required for an equal split; optional (must match the sum) for custom shares. */
  @ApiPropertyOptional({ example: '100.00', description: 'Required for an equal split' })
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

  /** When unpaid shares become overdue and reminders start. */
  @ApiPropertyOptional({ description: 'ISO 8601' })
  @IsOptional()
  @IsISO8601({ strict: true })
  dueAt?: string;

  @ApiProperty({ type: [ParticipantDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_PARTICIPANTS)
  @ValidateNested({ each: true })
  @Type(() => ParticipantDto)
  participants: ParticipantDto[];
}

export class PaySplitShareDto {
  /** Wallet of the payer, in the bill currency. */
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  fromWalletId: string;
}

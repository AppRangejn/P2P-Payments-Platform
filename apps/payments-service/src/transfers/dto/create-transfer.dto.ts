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
import { Currency, SUPPORTED_CURRENCIES } from '../../money/currencies';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * Request body of `POST /transfers`.
 *
 * Changed from the starter (README "API changes"): `amount` is a decimal
 * string in major units instead of a JSON number (no floating point on money),
 * the recipient must be an email (the only identifier ledger resolves), and
 * `toCurrency` is new. The owner is never taken from the body, only from the
 * access token.
 */
export class CreateTransferDto {
  @ApiProperty({ format: 'uuid', description: 'Sender wallet (must be mine)' })
  @IsUUID()
  fromWalletId: string;

  /**
   * Recipient email, trimmed only. Case is kept on purpose: ledger looks the
   * user up by exact email, so changing the case could make a real recipient
   * unresolvable.
   */
  @ApiProperty({ example: 'bob@example.com', description: 'Recipient email' })
  @Transform(trim)
  @IsEmail()
  @MaxLength(254)
  toWalletIdentifier: string;

  /** Major units, e.g. "20.00". The currency-specific rules apply in the service. */
  @ApiProperty({ example: '20.00', description: 'Decimal string in major units' })
  @IsString()
  @MaxLength(32)
  @Matches(/^(0|[1-9]\d*)(\.\d+)?$/, {
    message: 'amount must be a decimal string in major units, e.g. "20.00"',
  })
  amount: string;

  /** Currency of the sender's wallet; the amount is debited in it. */
  @ApiProperty({ enum: SUPPORTED_CURRENCIES })
  @IsIn(SUPPORTED_CURRENCIES)
  currency: Currency;

  /** Currency the recipient receives; omitted = same as `currency`. */
  @ApiPropertyOptional({ enum: SUPPORTED_CURRENCIES })
  @IsOptional()
  @IsIn(SUPPORTED_CURRENCIES)
  toCurrency?: Currency;
}

import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches, MaxLength } from 'class-validator';

/**
 * Shared shape check for money amounts at the HTTP edge: a decimal string in
 * major units ("20.00"). JSON numbers are rejected (floating point). The
 * currency-specific rules (decimal places, limits) are applied by the domain
 * once the wallet's currency is known.
 */
export class AmountDto {
  @ApiProperty({ example: '20.00', description: 'Decimal string in major units' })
  @IsString()
  @MaxLength(32)
  @Matches(/^(0|[1-9]\d*)(\.\d+)?$/, {
    message: 'amount must be a decimal string in major units, e.g. "20.00"',
  })
  amount: string;
}

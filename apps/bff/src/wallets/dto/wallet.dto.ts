import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsString, Matches, MaxLength } from 'class-validator';
import { SUPPORTED_CURRENCIES } from '../../common/currencies';

export class CreateWalletDto {
  @ApiProperty({ enum: SUPPORTED_CURRENCIES })
  @IsIn(SUPPORTED_CURRENCIES)
  currency!: string;
}

/** Money is a decimal STRING in major units: JSON numbers are refused (floats). */
export class AmountDto {
  @ApiProperty({ example: '20.00' })
  @IsString()
  @MaxLength(32)
  @Matches(/^(0|[1-9]\d*)(\.\d+)?$/, {
    message: 'amount must be a decimal string in major units, e.g. "20.00"',
  })
  amount!: string;
}

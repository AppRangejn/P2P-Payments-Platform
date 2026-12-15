import { IsIn } from 'class-validator';

export class CreateWalletDto {
  @IsIn(['USD', 'EUR', 'UAH'])
  currency: string;
}

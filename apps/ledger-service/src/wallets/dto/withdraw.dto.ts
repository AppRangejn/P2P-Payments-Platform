import { AmountDto } from './amount';

// Breaking change (event-sourcing refactor): `amount` is a decimal string in
// major units ("20.00") instead of a JSON number, so money never passes
// through floating point. See README "API changes".
export class WithdrawDto extends AmountDto {}

import { requestHash } from '../common/idempotency';
import { Currency } from '../money/currencies';
import { parseAmount } from '../money/money';
import { CreateTransferDto } from './dto/create-transfer.dto';

/** A validated request in canonical form: what is stored and hashed. */
export interface TransferRequest {
  fromWalletId: string;
  toIdentifier: string;
  amountMinor: bigint;
  currency: Currency;
  toCurrency: Currency;
}

/**
 * Canonical form of a request. The hash is computed over PARSED values
 * (minor units, defaulted `toCurrency`, lower-cased wallet id; the recipient email is hashed as typed; ledger lower-cases it when it resolves the wallet), not the raw text:
 * "10" and "10.00", or an omitted `toCurrency` and an explicit equal one, are
 * the same operation, and a retry that spells it differently must replay
 * instead of being rejected as a different body (422).
 * Throws InvalidAmountError for an amount the currency cannot hold.
 */
export function canonicalize(dto: CreateTransferDto): TransferRequest {
  return {
    fromWalletId: dto.fromWalletId.toLowerCase(),
    toIdentifier: dto.toWalletIdentifier.trim(),
    amountMinor: parseAmount(dto.amount, dto.currency),
    currency: dto.currency,
    toCurrency: dto.toCurrency ?? dto.currency,
  };
}

/**
 * `splitShareId` binds a key to ONE share: without it the same key and an
 * identical body for two different shares of the same payer would replay the
 * first share's transfer. Plain transfers hash exactly as before.
 */
export function hashTransferRequest(
  req: TransferRequest,
  splitShareId?: string,
): string {
  return requestHash([
    'transfer.create.v1',
    req.fromWalletId,
    req.toIdentifier,
    req.amountMinor.toString(),
    req.currency,
    req.toCurrency,
    ...(splitShareId ? ['split-share', splitShareId] : []),
  ]);
}

import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { InvalidAmountError } from '../../src/money/money';
import { CreateTransferDto } from '../../src/transfers/dto/create-transfer.dto';
import {
  canonicalize,
  hashTransferRequest,
} from '../../src/transfers/transfer-request';
import { TransferRow, toTransferView } from '../../src/transfers/transfer-view';

const WALLET = '3f2b8c1e-6a0d-4d57-9b0e-1c2d3e4f5a6b';

function dto(over: Record<string, unknown> = {}): CreateTransferDto {
  return plainToInstance(CreateTransferDto, {
    fromWalletId: WALLET,
    toWalletIdentifier: 'Bob@Example.com ',
    amount: '10.00',
    currency: 'USD',
    ...over,
  });
}

/** Mirrors the global ValidationPipe flags of main.ts. */
function errors(over: Record<string, unknown>): string[] {
  return validateSync(dto(over), {
    whitelist: true,
    forbidNonWhitelisted: true,
  }).map((e) => e.property);
}

describe('CreateTransferDto', () => {
  it('accepts a valid body, with and without toCurrency', () => {
    expect(errors({})).toEqual([]);
    expect(errors({ toCurrency: 'EUR' })).toEqual([]);
  });

  it('rejects a JSON number amount (starter contract changed to string)', () => {
    expect(errors({ amount: 10 })).toContain('amount');
  });

  it.each(['-1', '1e3', '1,5', '', ' 1'])('rejects amount %j', (amount) => {
    expect(errors({ amount })).toContain('amount');
  });

  it('rejects unknown currency, bad wallet id and non-email recipient', () => {
    expect(errors({ currency: 'XXX' })).toContain('currency');
    expect(errors({ toCurrency: 'XXX' })).toContain('toCurrency');
    expect(errors({ fromWalletId: 'nope' })).toContain('fromWalletId');
    expect(errors({ toWalletIdentifier: 'not-an-email' })).toContain(
      'toWalletIdentifier',
    );
  });

  it('rejects unknown fields such as an owner smuggled in the body', () => {
    expect(errors({ ownerId: WALLET })).toContain('ownerId');
  });
});

describe('canonicalize + hashTransferRequest', () => {
  const hash = (over: Record<string, unknown> = {}) =>
    hashTransferRequest(canonicalize(dto(over)));

  it('treats equivalent spellings as one request', () => {
    const base = hash();
    expect(hash({ amount: '10' })).toBe(base);
    expect(hash({ amount: '10.0' })).toBe(base);
    expect(hash({ toCurrency: 'USD' })).toBe(base); // omitted == same currency
    expect(hash({ toWalletIdentifier: '  Bob@Example.com' })).toBe(base); // trimmed
    expect(hash({ fromWalletId: WALLET.toUpperCase() })).toBe(base);
  });

  it.each([
    ['amount', { amount: '10.01' }],
    ['currency', { currency: 'EUR' }],
    ['toCurrency', { toCurrency: 'UAH' }],
    ['recipient', { toWalletIdentifier: 'carol@example.com' }],
    [
      'recipient case (ledger matches exactly)',
      { toWalletIdentifier: 'bob@example.com' },
    ],
    ['source wallet', { fromWalletId: '4f2b8c1e-6a0d-4d57-9b0e-1c2d3e4f5a6b' }],
  ])('a different %s is a different request', (_name, over) => {
    expect(hash(over)).not.toBe(hash());
  });

  it('works in minor units, never through floating point', () => {
    expect(canonicalize(dto({ amount: '0.10' })).amountMinor).toBe(10n);
    expect(canonicalize(dto({ amount: '999999999.99' })).amountMinor).toBe(
      99999999999n,
    );
  });

  it('refuses an amount the currency cannot hold instead of rounding', () => {
    expect(() => canonicalize(dto({ amount: '1.001' }))).toThrow(
      InvalidAmountError,
    );
    expect(() => canonicalize(dto({ amount: '0' }))).toThrow(
      InvalidAmountError,
    );
  });
});

describe('toTransferView', () => {
  const now = new Date('2026-12-16T10:00:00Z');
  const row: TransferRow = {
    id: 'a0000000-0000-4000-8000-000000000001',
    owner_id: WALLET,
    idempotency_key: 'secret-key',
    request_hash: 'secret-hash',
    correlation_id: WALLET,
    from_wallet_id: WALLET,
    to_identifier: 'bob@example.com',
    amount_minor: '1050',
    currency: 'USD',
    to_currency: 'EUR',
    credit_minor: null,
    fx_rate: null,
    state: 'CREATED',
    failure_reason: null,
    attempts: 0,
    next_attempt_at: now,
    deadline_at: now,
    created_at: now,
    updated_at: now,
  };

  it('formats amounts as strings and hides internals', () => {
    const view = toTransferView(row, [], now);
    expect(view.amount).toBe('10.50');
    expect(view.status).toBe('processing');
    expect(view.credit).toBeNull();
    expect(JSON.stringify(view)).not.toMatch(/secret|owner_id|request_hash/);
  });

  it('shows the credit leg once the quote exists and derives retry_pending', () => {
    const view = toTransferView(
      {
        ...row,
        credit_minor: '990',
        fx_rate: '0.94',
        attempts: 2,
        next_attempt_at: new Date(now.getTime() + 5000),
      },
      [],
      now,
    );
    expect(view.credit).toEqual({
      amount: '9.90',
      currency: 'EUR',
      rate: '0.94',
    });
    expect(view.status).toBe('retry_pending');
  });
});

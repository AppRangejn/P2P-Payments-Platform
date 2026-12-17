import { PermanentError, UUID_RE, isRecord } from './envelope';

/**
 * Payload contracts of the events this service understands (schemaVersion 1).
 * A producer may ADD fields (ignored here); a missing or mistyped field is a
 * permanent error, because retrying cannot fix it.
 */
export const SUPPORTED_SCHEMA_VERSION = 1;

/** Decimal string in major units, e.g. "12.50" (API amounts, ADR 0005 notes). */
const DECIMAL_RE = /^\d{1,24}(\.\d{1,8})?$/;
/** Non-negative integer string in minor units. */
const MINOR_RE = /^\d{1,30}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const TOKEN_RE = /^[a-z_]{1,64}$/;

const STATES = [
  'CREATED',
  'RISK_CHECKED',
  'RESOLVED',
  'HOLDING',
  'HELD',
  'CAPTURING',
  'COMPENSATING',
  'COMPLETED',
  'FAILED',
] as const;
export type TransferState = (typeof STATES)[number];

export interface Money {
  amount: string;
  currency: string;
}

export interface TransferCreatedPayload {
  transferId: string;
  ownerId: string;
  amount: string;
  currency: string;
  toCurrency: string;
}

export interface TransferStatusPayload {
  transferId: string;
  ownerId: string;
  recipientUserId: string | null;
  state: TransferState;
  amount: string;
  currency: string;
  credit: Money | null;
  reason: string | null;
  terminal: boolean;
}

export interface BalanceChangedPayload {
  accountId: string;
  ownerId: string;
  currency: string;
  postedMinor: string;
  heldMinor: string;
  availableMinor: string;
  streamVersion: number;
}

function bad(what: string): never {
  throw new PermanentError(`invalid payload: ${what}`, 'invalid_payload');
}

function uuid(p: Record<string, unknown>, key: string): string {
  const v = p[key];
  if (typeof v !== 'string' || !UUID_RE.test(v)) bad(key);
  return v.toLowerCase();
}

function pattern(p: Record<string, unknown>, key: string, re: RegExp): string {
  const v = p[key];
  if (typeof v !== 'string' || !re.test(v)) bad(key);
  return v;
}

function money(v: unknown, key: string): Money {
  if (!isRecord(v)) bad(key);
  return {
    amount: pattern(v, 'amount', DECIMAL_RE),
    currency: pattern(v, 'currency', CURRENCY_RE),
  };
}

export function requireSchemaVersion(version: number): void {
  if (version !== SUPPORTED_SCHEMA_VERSION) {
    throw new PermanentError(
      `unsupported schemaVersion ${version}`,
      'unsupported_schema_version',
    );
  }
}

export function parseTransferCreated(
  p: Record<string, unknown>,
): TransferCreatedPayload {
  return {
    transferId: uuid(p, 'transferId'),
    ownerId: uuid(p, 'ownerId'),
    amount: pattern(p, 'amount', DECIMAL_RE),
    currency: pattern(p, 'currency', CURRENCY_RE),
    toCurrency: pattern(p, 'toCurrency', CURRENCY_RE),
  };
}

export function parseTransferStatus(
  p: Record<string, unknown>,
): TransferStatusPayload {
  const state = p.state;
  if (
    typeof state !== 'string' ||
    !(STATES as readonly string[]).includes(state)
  ) {
    bad('state');
  }
  if (typeof p.terminal !== 'boolean') bad('terminal');
  const recipient = p.recipientUserId;
  if (recipient !== null && recipient !== undefined) {
    if (typeof recipient !== 'string' || !UUID_RE.test(recipient))
      bad('recipientUserId');
  }
  const reason = p.reason;
  if (reason !== undefined && reason !== null) {
    if (typeof reason !== 'string' || !TOKEN_RE.test(reason)) bad('reason');
  }
  return {
    transferId: uuid(p, 'transferId'),
    ownerId: uuid(p, 'ownerId'),
    recipientUserId:
      typeof recipient === 'string' ? recipient.toLowerCase() : null,
    state: state as TransferState,
    amount: pattern(p, 'amount', DECIMAL_RE),
    currency: pattern(p, 'currency', CURRENCY_RE),
    credit:
      p.credit === null || p.credit === undefined
        ? null
        : money(p.credit, 'credit'),
    reason: typeof reason === 'string' ? reason : null,
    terminal: p.terminal,
  };
}

export function parseBalanceChanged(
  p: Record<string, unknown>,
): BalanceChangedPayload {
  const version = p.streamVersion;
  if (
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 0
  ) {
    bad('streamVersion');
  }
  return {
    accountId: uuid(p, 'accountId'),
    ownerId: uuid(p, 'ownerId'),
    currency: pattern(p, 'currency', CURRENCY_RE),
    postedMinor: pattern(p, 'postedMinor', MINOR_RE),
    heldMinor: pattern(p, 'heldMinor', MINOR_RE),
    availableMinor: pattern(p, 'availableMinor', MINOR_RE),
    streamVersion: version,
  };
}

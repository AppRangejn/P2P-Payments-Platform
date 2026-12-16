import { Response } from 'express';
import { CommandResult } from './infrastructure/ledger-store';

/**
 * Writes a ledger command result: the stored status code, and
 * `Idempotent-Replayed: true` when the response came from the idempotency
 * store instead of a new execution.
 */
export function reply(res: Response, result: CommandResult): unknown {
  res.status(result.status);
  if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
  return result.body;
}

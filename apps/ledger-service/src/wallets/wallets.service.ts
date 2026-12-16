import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  AccountState,
  credit,
  debit,
  deposit,
  formatMinor,
  isCurrency,
  parseAmount,
  withdraw,
} from '../ledger/domain';
import { requestHash } from '../ledger/idempotency';
import {
  CommandResult,
  LedgerStore,
} from '../ledger/infrastructure/ledger-store';

export interface MoneyCommandOptions {
  idempotencyKey?: string;
  correlationId?: string;
}

/** Public wallet representation. `balance` keeps the starter's field name. */
export interface WalletView {
  id: string;
  ownerId: string;
  currency: string;
  /** Posted (settled) balance, decimal string in major units. */
  balance: string;
  /** What can be spent now: balance minus reserved (held) money. */
  available: string;
  held: string;
}

export function toWalletView(state: AccountState): WalletView {
  return {
    id: state.accountId,
    ownerId: state.ownerId as string,
    currency: state.currency,
    balance: formatMinor(state.postedMinor, state.currency),
    available: formatMinor(state.postedMinor - state.heldMinor, state.currency),
    held: formatMinor(state.heldMinor, state.currency),
  };
}

/**
 * Wallets = user accounts of the event-sourced ledger (ADR 0003). The
 * starter's mutable `balance` column is gone: balances are the synchronous
 * projection `account_balances`, changed only by appending events.
 *
 * Deposit/withdraw stay as mock bank rails (spec §9): each is a journal
 * entry between the wallet and its `external:<CUR>` system account shard.
 */
@Injectable()
export class WalletsService {
  constructor(private readonly ledger: LedgerStore) {}

  async getOrCreateForUser(
    userId: string,
    currency = 'USD',
  ): Promise<WalletView> {
    if (!isCurrency(currency)) {
      throw new BadRequestException('Unsupported currency');
    }
    const state = await this.ledger.openUserAccount(userId, currency, {
      actor: { type: 'user', id: userId },
    });
    return toWalletView(state);
  }

  async listForUser(userId: string): Promise<WalletView[]> {
    return (await this.ledger.listUserAccounts(userId)).map(toWalletView);
  }

  /**
   * Loads a wallet only if it belongs to the caller (F2). A foreign wallet is
   * reported exactly like a missing one (404), so ids cannot be probed.
   */
  async getById(walletId: string, userId: string): Promise<WalletView> {
    return toWalletView(await this.ownWallet(walletId, userId));
  }

  deposit(
    walletId: string,
    userId: string,
    amount: string,
    options: MoneyCommandOptions = {},
  ): Promise<CommandResult> {
    return this.moveMoney('deposit', walletId, userId, amount, options);
  }

  withdraw(
    walletId: string,
    userId: string,
    amount: string,
    options: MoneyCommandOptions = {},
  ): Promise<CommandResult> {
    return this.moveMoney('withdraw', walletId, userId, amount, options);
  }

  /**
   * F1 is preserved by construction: the wallet row is locked (FOR UPDATE,
   * bounded wait -> 409) for the whole decide-and-write transaction, so
   * concurrent operations cannot compute from a stale balance.
   */
  private async moveMoney(
    operation: 'deposit' | 'withdraw',
    walletId: string,
    userId: string,
    amountInput: string,
    { idempotencyKey, correlationId }: MoneyCommandOptions,
  ): Promise<CommandResult> {
    // Owner and currency never change, so this unlocked pre-read only picks
    // the accounts to lock; ownership is checked again under the lock.
    const wallet = await this.ownWallet(walletId, userId);
    const amount = parseAmount(amountInput, wallet.currency);
    const externalId = await this.ledger.systemAccountFor(
      'external',
      wallet.currency,
      walletId,
    );
    const entryId = randomUUID();

    return this.ledger.execute({
      lock: [walletId, externalId],
      idempotency: idempotencyKey
        ? {
            scope: `user:${userId}`,
            key: idempotencyKey,
            requestHash: requestHash([operation, walletId, amountInput]),
          }
        : undefined,
      metadata: {
        actor: { type: 'user', id: userId },
        correlationId: correlationId ?? randomUUID(),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
      decide: (uow) => {
        const user = uow.get(walletId);
        if (!user || user.ownerId !== userId) {
          throw new NotFoundException('Гаманець не знайдено');
        }
        const external = uow.require(externalId);
        if (operation === 'deposit') {
          uow.append(walletId, deposit(user, entryId, amount));
          uow.append(
            externalId,
            debit(external, entryId, amount, 'deposit', walletId),
          );
        } else {
          uow.append(walletId, withdraw(user, entryId, amount));
          uow.append(
            externalId,
            credit(external, entryId, amount, 'withdrawal', walletId),
          );
        }
        return { status: 201, body: toWalletView(uow.require(walletId)) };
      },
    });
  }

  private async ownWallet(
    walletId: string,
    userId: string,
  ): Promise<AccountState> {
    const wallet = await this.ledger.findUserAccount(walletId, userId);
    if (!wallet) {
      throw new NotFoundException('Гаманець не знайдено');
    }
    return wallet;
  }
}

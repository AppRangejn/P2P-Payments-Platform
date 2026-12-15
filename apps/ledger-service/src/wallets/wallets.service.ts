import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { Wallet } from './entities/wallet.entity';

// Postgres SQLSTATE raised when `lock_timeout` expires.
const PG_LOCK_NOT_AVAILABLE = '55P03';
// Upper bound for waiting on a busy wallet: a hot wallet must not hold pool
// connections indefinitely and starve requests for other wallets.
const WALLET_LOCK_TIMEOUT = '5s';

@Injectable()
export class WalletsService {
  constructor(
    @InjectRepository(Wallet) private readonly wallets: Repository<Wallet>,
  ) {}

  async getOrCreateForUser(userId: string, currency = 'USD'): Promise<Wallet> {
    let wallet = await this.wallets.findOne({ where: { ownerId: userId, currency } });
    if (!wallet) {
      wallet = await this.wallets.save(
        this.wallets.create({ ownerId: userId, currency, balance: '0' }),
      );
    }
    return wallet;
  }

  async listForUser(userId: string): Promise<Wallet[]> {
    return this.wallets.find({ where: { ownerId: userId } });
  }

  /**
   * Loads a wallet only if it belongs to the caller (F2). A foreign wallet is
   * reported exactly like a missing one (404), so ids cannot be probed.
   */
  async getById(walletId: string, userId: string): Promise<Wallet> {
    const wallet = await this.wallets.findOne({
      where: { id: walletId, ownerId: userId },
    });
    if (!wallet) {
      throw new NotFoundException('Гаманець не знайдено');
    }
    return wallet;
  }

  async deposit(
    walletId: string,
    userId: string,
    amount: number,
  ): Promise<Wallet> {
    return this.changeBalance(walletId, userId, (current) => current + amount);
  }

  async withdraw(
    walletId: string,
    userId: string,
    amount: number,
  ): Promise<Wallet> {
    return this.changeBalance(walletId, userId, (current) => {
      if (current < amount) {
        throw new BadRequestException('Недостатньо коштів');
      }
      return current - amount;
    });
  }

  /**
   * F1: read -> check -> write of the balance runs in ONE transaction that
   * holds a row lock (SELECT ... FOR UPDATE). Concurrent operations on the
   * same wallet queue up behind the lock, so none of them computes from a
   * stale balance: no lost updates, no spending more than the balance.
   * The ownership filter is part of the locked query (F2), so a foreign
   * wallet is neither read nor locked.
   *
   * Waiting for the lock is bounded by `lock_timeout`; on expiry the caller
   * gets 409 and may retry (nothing was changed).
   *
   * Interim fix: the balance column itself is replaced by an event-sourced
   * projection in the ledger refactor; the tests that prove F1/F2 stay.
   */
  private async changeBalance(
    walletId: string,
    userId: string,
    apply: (current: number) => number,
  ): Promise<Wallet> {
    try {
      return await this.wallets.manager.transaction(async (manager) => {
        // SET LOCAL: applies to this transaction only.
        await manager.query(
          `SET LOCAL lock_timeout = '${WALLET_LOCK_TIMEOUT}'`,
        );
        const wallet = await manager.findOne(Wallet, {
          where: { id: walletId, ownerId: userId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!wallet) {
          throw new NotFoundException('Гаманець не знайдено');
        }
        wallet.balance = apply(Number(wallet.balance)).toFixed(2);
        return manager.save(wallet);
      });
    } catch (err) {
      if (
        err instanceof QueryFailedError &&
        (err.driverError as { code?: string } | undefined)?.code ===
          PG_LOCK_NOT_AVAILABLE
      ) {
        throw new ConflictException('Wallet is busy, retry the request');
      }
      throw err;
    }
  }
}

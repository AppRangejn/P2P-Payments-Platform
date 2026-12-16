import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { UnitOfWork } from '../src/ledger/application/unit-of-work';
import { AccountState, DomainError, LedgerEvent } from '../src/ledger/domain';
import {
  CommandResult,
  LedgerCommand,
  LedgerStore,
} from '../src/ledger/infrastructure/ledger-store';
import { WalletsService } from '../src/wallets/wallets.service';

/**
 * Changed for the event-sourcing refactor (see README "Changes to existing
 * tests"): the service no longer reads/saves a TypeORM `Wallet` with a
 * mutable `balance`, it decides events through the ledger. The repository
 * mocks are replaced by an in-memory LedgerStore that runs the real
 * UnitOfWork (reducer + double-entry gate) and commits only on success, like
 * the database transaction. The three original behaviours are still tested.
 */
class InMemoryLedger {
  readonly accounts = new Map<string, AccountState>();
  readonly committed: Array<{ accountId: string; event: LedgerEvent }> = [];
  readonly executed: LedgerCommand[] = [];

  async findUserAccount(accountId: string, ownerId: string) {
    const a = this.accounts.get(accountId);
    return a && a.kind === 'user' && a.ownerId === ownerId ? a : undefined;
  }

  async systemAccountFor() {
    return 'external-usd-shard';
  }

  async execute(command: LedgerCommand): Promise<CommandResult> {
    this.executed.push(command);
    const states = command.lock
      .map((id) => this.accounts.get(id))
      .filter((s): s is AccountState => s !== undefined);
    const uow = new UnitOfWork(states);
    const response = command.decide(uow);
    uow.postings(); // double-entry gate, as before a real commit
    // Commit: only reached when nothing above threw.
    for (const { state } of uow.touched()) {
      this.accounts.set(state.accountId, state);
    }
    this.committed.push(...uow.appended);
    return { ...response, replayed: false };
  }
}

function account(
  accountId: string,
  overrides: Partial<AccountState> = {},
): AccountState {
  return {
    accountId,
    kind: 'user',
    currency: 'USD',
    ownerId: 'user-1',
    status: 'active',
    postedMinor: 0n,
    heldMinor: 0n,
    activeHolds: new Map(),
    version: 2,
    ...overrides,
  };
}

describe('WalletsService', () => {
  let service: WalletsService;
  let ledger: InMemoryLedger;

  beforeEach(async () => {
    ledger = new InMemoryLedger();
    ledger.accounts.set(
      'wallet-1',
      account('wallet-1', { postedMinor: 10000n }),
    );
    ledger.accounts.set(
      'external-usd-shard',
      account('external-usd-shard', { kind: 'external', ownerId: null }),
    );

    const moduleRef = await Test.createTestingModule({
      providers: [WalletsService, { provide: LedgerStore, useValue: ledger }],
    }).compile();
    service = moduleRef.get(WalletsService);
  });

  it('increases balance on deposit', async () => {
    const result = await service.deposit('wallet-1', 'user-1', '50.00');

    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      balance: '150.00',
      available: '150.00',
    });
    // Double entry: the money came from the external system account.
    expect(ledger.accounts.get('external-usd-shard')?.postedMinor).toBe(-5000n);
    expect(ledger.committed.map((c) => c.event.type)).toEqual([
      'MoneyDeposited',
      'AccountDebited',
    ]);
  });

  it('does not allow withdrawing more than the current balance', async () => {
    // F3: awaited, and the error is checked (the starter version passed
    // even without the balance check).
    await expect(
      service.withdraw('wallet-1', 'user-1', '500.00'),
    ).rejects.toMatchObject({
      constructor: DomainError,
      code: 'INSUFFICIENT_FUNDS',
    });
    // Nothing was committed: balance unchanged, no events.
    expect(ledger.accounts.get('wallet-1')?.postedMinor).toBe(10000n);
    expect(ledger.committed).toHaveLength(0);
  });

  it('locks the wallet together with its counterparty and checks the owner', async () => {
    await service.withdraw('wallet-1', 'user-1', '30.00');
    expect(ledger.executed).toHaveLength(1);
    expect(ledger.executed[0].lock).toEqual(['wallet-1', 'external-usd-shard']);
    expect(ledger.accounts.get('wallet-1')?.postedMinor).toBe(7000n);
    expect(ledger.accounts.get('external-usd-shard')?.postedMinor).toBe(3000n);

    // Someone else's wallet: 404 before anything is locked or decided.
    await expect(
      service.withdraw('wallet-1', 'intruder', '1.00'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(ledger.executed).toHaveLength(1);
  });

  it('re-checks ownership under the lock (state may differ from the pre-read)', async () => {
    const original = ledger.execute.bind(ledger);
    jest.spyOn(ledger, 'execute').mockImplementation(async (command) => {
      // Simulate the locked row belonging to someone else.
      ledger.accounts.set(
        'wallet-1',
        account('wallet-1', { ownerId: 'other' }),
      );
      return original(command);
    });
    await expect(
      service.deposit('wallet-1', 'user-1', '1.00'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(ledger.committed).toHaveLength(0);
  });

  it('rejects an amount with more decimals than the currency allows', async () => {
    await expect(
      service.deposit('wallet-1', 'user-1', '1.001'),
    ).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
    expect(ledger.executed).toHaveLength(0);
  });

  it('forwards the idempotency key scoped to the caller, bound to the request', async () => {
    await service.deposit('wallet-1', 'user-1', '5.00', {
      idempotencyKey: 'key-1',
    });
    await service.deposit('wallet-1', 'user-1', '6.00', {
      idempotencyKey: 'key-1',
    });
    const [first, second] = ledger.executed.map((c) => c.idempotency);
    expect(first).toMatchObject({ scope: 'user:user-1', key: 'key-1' });
    // Same key, different body -> different hash -> the store answers 422.
    expect(first?.requestHash).not.toBe(second?.requestHash);
  });
});

import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { WalletsService } from '../src/wallets/wallets.service';
import { Wallet } from '../src/wallets/entities/wallet.entity';

describe('WalletsService', () => {
  let service: WalletsService;
  let walletsRepo: {
    findOne: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  // The transactional entity manager used by deposit/withdraw (F1 fix);
  // it delegates to the repository mocks so the tests below keep their setup.
  let txManager: { query: jest.Mock; findOne: jest.Mock; save: jest.Mock };

  beforeEach(async () => {
    walletsRepo = {
      findOne: jest.fn(),
      save: jest.fn(async (w) => w),
      create: jest.fn((w) => w),
      manager: { transaction: jest.fn() },
    };
    txManager = {
      query: jest.fn(),
      findOne: jest.fn((_entity, options) => walletsRepo.findOne(options)),
      save: jest.fn((wallet) => walletsRepo.save(wallet)),
    };
    walletsRepo.manager.transaction.mockImplementation((work) =>
      work(txManager),
    );

    const moduleRef = await Test.createTestingModule({
      providers: [
        WalletsService,
        { provide: getRepositoryToken(Wallet), useValue: walletsRepo },
      ],
    }).compile();

    service = moduleRef.get(WalletsService);
  });

  it('increases balance on deposit', async () => {
    walletsRepo.findOne.mockResolvedValueOnce({
      id: 'wallet-1',
      balance: '100.00',
    });
    const result = await service.deposit('wallet-1', 'user-1', 50);
    expect(result.balance).toBe('150.00');
  });

  it('does not allow withdrawing more than the current balance', async () => {
    walletsRepo.findOne.mockResolvedValueOnce({
      id: 'wallet-1',
      balance: '100.00',
    });
    // F3: the original version called withdraw() without awaiting it and
    // asserted inside .catch(), so it passed even with the balance check
    // removed. The rejection is now awaited and its type checked.
    await expect(service.withdraw('wallet-1', 'user-1', 500)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(walletsRepo.save).not.toHaveBeenCalled();
  });

  it('locks the wallet row and filters by owner inside a transaction', async () => {
    walletsRepo.findOne.mockResolvedValueOnce({
      id: 'wallet-1',
      balance: '100.00',
    });
    await service.withdraw('wallet-1', 'user-1', 30);
    expect(walletsRepo.manager.transaction).toHaveBeenCalledTimes(1);
    expect(txManager.query).toHaveBeenCalledWith(
      expect.stringContaining('SET LOCAL lock_timeout'),
    );
    expect(txManager.findOne).toHaveBeenCalledWith(expect.anything(), {
      where: { id: 'wallet-1', ownerId: 'user-1' },
      lock: { mode: 'pessimistic_write' },
    });
  });
});

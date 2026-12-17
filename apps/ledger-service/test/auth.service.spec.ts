import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { QueryFailedError } from 'typeorm';
import { AuthService } from '../src/auth/auth.service';
import { User } from '../src/auth/entities/user.entity';
import { TOKEN_KEYS } from '../src/auth/token-keys';
import { testKeyMaterial } from './support/keys';

describe('AuthService', () => {
  let service: AuthService;
  let usersRepo: { findOne: jest.Mock; save: jest.Mock; create: jest.Mock };

  beforeEach(async () => {
    usersRepo = {
      findOne: jest.fn(),
      save: jest.fn(async (u) => ({ id: 'user-1', ...u })),
      create: jest.fn((u) => u),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: getRepositoryToken(User), useValue: usersRepo },
        JwtService,
        // Keys are injected (ADR 0005) instead of read from env fallbacks.
        { provide: TOKEN_KEYS, useValue: testKeyMaterial() },
      ],
    }).compile();

    service = moduleRef.get(AuthService);
  });

  it('registers a new user and returns a token pair', async () => {
    usersRepo.findOne.mockResolvedValueOnce(null);
    const result = await service.register({
      email: 'new@example.com',
      password: 'password123',
    });
    expect(result.accessToken).toBeDefined();
    expect(result.refreshToken).toBeDefined();
  });

  it('rejects registration with an already-used email', async () => {
    usersRepo.findOne.mockResolvedValueOnce({ id: 'user-1' });
    await expect(
      service.register({ email: 'dup@example.com', password: 'password123' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('maps a unique-violation from a parallel register of the same email to 409, not 500', async () => {
    // Both requests passed the findOne check; the loser hits the UNIQUE index.
    usersRepo.findOne.mockResolvedValueOnce(null);
    usersRepo.save.mockRejectedValueOnce(
      Object.assign(new QueryFailedError('insert', [], new Error('dup')), {
        driverError: { code: '23505' },
      }),
    );
    await expect(
      service.register({ email: 'race@example.com', password: 'password123' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('still surfaces unrelated database errors on register', async () => {
    usersRepo.findOne.mockResolvedValueOnce(null);
    usersRepo.save.mockRejectedValueOnce(new Error('connection lost'));
    await expect(
      service.register({ email: 'x@example.com', password: 'password123' }),
    ).rejects.toThrow('connection lost');
  });

  it('rejects login with a wrong password', async () => {
    usersRepo.findOne.mockResolvedValueOnce({
      id: 'user-1',
      email: 'a@example.com',
      passwordHash: await bcrypt.hash('correct-password', 10),
    });
    await expect(
      service.login({ email: 'a@example.com', password: 'wrong-password' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LoginDto, RegisterDto } from '../../src/auth/dto/credentials.dto';

const errorsFor = async <T extends object>(cls: new () => T, body: object) =>
  (await validate(plainToInstance(cls, body))).map((e) => e.property);

describe('credential DTOs', () => {
  it('register refuses passwords bcrypt would silently truncate (> 72)', async () => {
    // bcrypt reads 72 bytes only: two passwords differing after that would collide.
    expect(await errorsFor(RegisterDto, { email: 'a@b.co', password: 'x'.repeat(73) })).toContain('password');
    expect(await errorsFor(RegisterDto, { email: 'a@b.co', password: 'x'.repeat(72) })).toEqual([]);
  });

  it('register still requires at least 8 characters', async () => {
    expect(await errorsFor(RegisterDto, { email: 'a@b.co', password: 'short' })).toContain('password');
  });

  it('login keeps the wider bound so an old long password gets a 401, not a 400', async () => {
    expect(await errorsFor(LoginDto, { email: 'a@b.co', password: 'x'.repeat(100) })).toEqual([]);
    expect(await errorsFor(LoginDto, { email: 'a@b.co', password: 'x'.repeat(129) })).toContain('password');
  });

  it('register counts bytes, not characters: 40 Cyrillic letters are 80 bytes and would be truncated', async () => {
    expect(await errorsFor(RegisterDto, { email: 'a@b.co', password: 'ж'.repeat(40) })).toContain('password');
    expect(await errorsFor(RegisterDto, { email: 'a@b.co', password: 'ж'.repeat(36) })).toEqual([]); // 72 bytes
  });
});

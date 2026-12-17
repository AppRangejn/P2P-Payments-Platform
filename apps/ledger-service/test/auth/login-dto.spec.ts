import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LoginDto } from '../../src/auth/dto/login.dto';

const errors = async (password: unknown) =>
  (
    await validate(
      plainToInstance(LoginDto, { email: 'a@b.co', password }),
    )
  ).map((e) => e.property);

describe('LoginDto password bound', () => {
  // Registration caps at 72 bytes, but a ledger reachable without the BFF must
  // not hash arbitrarily large bodies; the BFF already caps login at 128.
  it('accepts up to 128 characters (old accounts stay able to log in)', async () => {
    expect(await errors('x'.repeat(128))).toEqual([]);
  });

  it('refuses 129 characters and an empty password', async () => {
    expect(await errors('x'.repeat(129))).toContain('password');
    expect(await errors('')).toContain('password');
  });
});

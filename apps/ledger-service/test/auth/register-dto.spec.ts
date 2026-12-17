import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RegisterDto } from '../../src/auth/dto/register.dto';

const errors = async (password: string) =>
  (
    await validate(
      plainToInstance(RegisterDto, { email: 'a@b.co', password }),
    )
  ).map((e) => e.property);

describe('RegisterDto password limits (bcrypt reads 72 BYTES)', () => {
  it('accepts 72 ASCII characters and 36 Cyrillic letters (72 bytes)', async () => {
    expect(await errors('x'.repeat(72))).toEqual([]);
    expect(await errors('ж'.repeat(36))).toEqual([]);
  });

  it('refuses 73 characters and 40 Cyrillic letters (80 bytes, would be truncated)', async () => {
    expect(await errors('x'.repeat(73))).toContain('password');
    expect(await errors('ж'.repeat(40))).toContain('password');
  });

  it('refuses a password shorter than 8', async () => {
    expect(await errors('short')).toContain('password');
  });
});

import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
import { MaxBytes } from './max-bytes';

export class LoginDto {
  @ApiProperty({ example: 'alice@example.com' })
  @Transform(trim)
  @IsEmail()
  @MaxLength(254)
  email!: string;

  // Upper bound: the password hash is expensive, so an unbounded body would
  // be a cheap CPU-exhaustion lever for an attacker.
  @ApiProperty({ minLength: 1, maxLength: 128 })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password!: string;
}

export class RegisterDto {
  @ApiProperty({ example: 'alice@example.com' })
  @Transform(trim)
  @IsEmail()
  @MaxLength(254)
  email!: string;

  // bcrypt (ledger) only reads the first 72 bytes: a longer password would be
  // silently truncated, so registration refuses it. Login keeps 128 above so
  // nobody is locked out by a 400 instead of a plain 401.
  @ApiProperty({ minLength: 8, maxLength: 72 })
  @IsString()
  @MinLength(8)
  @MaxLength(72)
  @MaxBytes(72)
  password!: string;
}

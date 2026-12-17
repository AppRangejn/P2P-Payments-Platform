import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { normalizeEmail } from '../normalize-email';
import { MaxBytes } from './max-bytes';
import { IsEmail, MaxLength, MinLength } from 'class-validator';

export class RegisterDto {
  @ApiProperty({ example: 'alice@example.com' })
  // Emails are case-insensitive: stored and compared lower-cased so
  // Alice@x.com and alice@x.com cannot become two accounts.
  @Transform(({ value }) =>
    typeof value === 'string' ? normalizeEmail(value) : value,
  )
  @IsEmail()
  email: string;

  // bcrypt only reads the first 72 bytes: a longer password would silently be
  // truncated, so the limit is explicit instead of a hidden weakness.
  @ApiProperty({ minLength: 8, maxLength: 72, writeOnly: true })
  @MinLength(8)
  @MaxLength(72)
  @MaxBytes(72)
  password: string;
}

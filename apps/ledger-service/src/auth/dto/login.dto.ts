import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { normalizeEmail } from '../normalize-email';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

export class LoginDto {
  @ApiProperty({ example: 'alice@example.com' })
  // Emails are case-insensitive: stored and compared lower-cased so
  // Alice@x.com and alice@x.com cannot become two accounts.
  @Transform(({ value }) =>
    typeof value === 'string' ? normalizeEmail(value) : value,
  )
  @IsEmail()
  email: string;

  // Upper bound only (bcrypt reads 72 bytes, but accounts created before the
  // register cap may be longer): keeps the hash input bounded without a 400
  // for a legitimate old password.
  @ApiProperty({ writeOnly: true, minLength: 1, maxLength: 128 })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password: string;
}

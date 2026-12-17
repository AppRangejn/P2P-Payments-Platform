import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { normalizeEmail } from '../normalize-email';
import { IsEmail, MinLength } from 'class-validator';

export class RegisterDto {
  @ApiProperty({ example: 'alice@example.com' })
  // Emails are case-insensitive: stored and compared lower-cased so
  // Alice@x.com and alice@x.com cannot become two accounts.
  @Transform(({ value }) =>
    typeof value === 'string' ? normalizeEmail(value) : value,
  )
  @IsEmail()
  email: string;

  @ApiProperty({ minLength: 8, writeOnly: true })
  @MinLength(8)
  password: string;
}

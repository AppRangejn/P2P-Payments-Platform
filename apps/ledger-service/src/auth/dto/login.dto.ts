import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { normalizeEmail } from '../normalize-email';
import { IsEmail, IsString } from 'class-validator';

export class LoginDto {
  @ApiProperty({ example: 'alice@example.com' })
  // Emails are case-insensitive: stored and compared lower-cased so
  // Alice@x.com and alice@x.com cannot become two accounts.
  @Transform(({ value }) =>
    typeof value === 'string' ? normalizeEmail(value) : value,
  )
  @IsEmail()
  email: string;

  @ApiProperty({ writeOnly: true })
  @IsString()
  password: string;
}

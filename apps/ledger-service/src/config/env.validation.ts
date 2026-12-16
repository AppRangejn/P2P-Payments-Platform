import { plainToInstance } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  Min,
  MinLength,
  validateSync,
} from 'class-validator';

/**
 * Environment contract of ledger-service. Validated once at startup so a
 * missing or weak setting stops the process instead of failing at runtime.
 */
export class EnvironmentVariables {
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT: number = 3001;

  @IsString()
  @IsNotEmpty()
  DATABASE_HOST!: string;

  @IsInt()
  @Min(1)
  @Max(65535)
  DATABASE_PORT: number = 5432;

  @IsString()
  @IsNotEmpty()
  DATABASE_USER!: string;

  @IsString()
  @IsNotEmpty()
  DATABASE_PASSWORD!: string;

  @IsString()
  @IsNotEmpty()
  DATABASE_NAME!: string;

  @IsInt()
  @Min(1)
  @Max(200)
  DATABASE_POOL_MAX: number = 20;

  @IsInt()
  @Min(100)
  @Max(60000)
  LEDGER_LOCK_TIMEOUT_MS: number = 5000;

  @IsInt()
  @Min(1000)
  @Max(120000)
  LEDGER_STATEMENT_TIMEOUT_MS: number = 10000;

  /** Comma-separated browser origins allowed by CORS; empty = no CORS. */
  @IsString()
  CORS_ORIGINS: string = '';

  // Secrets are required (no code-level fallbacks); a minimum length rejects
  // empty/trivial values. Key management itself moves to asymmetric keys with
  // the auth ADR.
  @IsString()
  @MinLength(16)
  JWT_ACCESS_SECRET!: string;

  @IsString()
  @MinLength(16)
  JWT_REFRESH_SECRET!: string;
}

export function validateEnv(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });
  if (errors.length > 0) {
    // Report property names and constraints only, never the values (secrets).
    const details = errors
      .map(
        (e) =>
          `${e.property}: ${Object.values(e.constraints ?? {}).join(', ')}`,
      )
      .join('; ');
    throw new Error(`Invalid environment: ${details}`);
  }
  return validated;
}

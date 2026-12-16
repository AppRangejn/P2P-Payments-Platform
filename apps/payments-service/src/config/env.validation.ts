import { plainToInstance } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsString,
  IsUrl,
  Max,
  Min,
  validateSync,
} from 'class-validator';

/**
 * Environment contract of payments-service. Validated once at startup so a
 * missing or weak setting stops the process instead of failing at runtime.
 * No secret has a code fallback; keys are file paths (mounted read-only).
 */
export class EnvironmentVariables {
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT: number = 3002;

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

  /** Base URL of ledger-service (internal API lives under /internal/v1). */
  @IsUrl({ require_tld: false, protocols: ['http', 'https'] })
  LEDGER_SERVICE_URL!: string;

  /**
   * Time budget of one transfer saga from creation. Before the hold is
   * placed an overrun fails the transfer; after it, the hold is released.
   */
  @IsInt()
  @Min(10)
  @Max(3600)
  SAGA_DEADLINE_SECONDS: number = 120;

  /** Comma-separated browser origins allowed by CORS; empty = no CORS. */
  @IsString()
  CORS_ORIGINS: string = '';

  // Auth keys (ADR 0005). Paths only; checked (curve, pair) at startup.
  /** Public key(s) that verify user access tokens signed by ledger. */
  @IsString()
  @IsNotEmpty()
  JWT_ACCESS_PUBLIC_KEY_FILES!: string;

  /** ES256 private key that signs service tokens for ledger's internal API. */
  @IsString()
  @IsNotEmpty()
  SERVICE_TOKEN_PRIVATE_KEY_FILE!: string;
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

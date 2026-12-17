import { plainToInstance } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  IsUrl,
  Max,
  Min,
  ValidateIf,
  validateSync,
} from 'class-validator';

const URL_OPTIONS = { require_tld: false, protocols: ['http', 'https'] };

/**
 * Environment contract of the BFF (ADR 0010). Validated once at startup so a
 * missing or unsafe setting stops the process instead of failing at runtime.
 * No secret has a code fallback; keys are file paths (mounted read-only).
 */
export class EnvironmentVariables {
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT: number = 3004;

  @IsUrl(URL_OPTIONS)
  LEDGER_SERVICE_URL!: string;

  @IsUrl(URL_OPTIONS)
  PAYMENTS_SERVICE_URL!: string;

  @IsUrl(URL_OPTIONS)
  NOTIFICATIONS_SERVICE_URL!: string;

  /** Jaeger query API (read-only), for the admin trace dashboard. */
  @IsUrl(URL_OPTIONS)
  JAEGER_QUERY_URL!: string;

  /**
   * Public WebSocket URL the browser should open (returned with the ticket).
   * Configured, never derived from request headers.
   */
  @IsUrl({ require_tld: false, protocols: ['ws', 'wss'] })
  WS_PUBLIC_URL!: string;

  /** Lifetime of a WebSocket ticket (single use, so keep it short). */
  @IsInt()
  @Min(5)
  @Max(60)
  TICKET_TTL_SECONDS: number = 30;

  /** Per-attempt timeout of one upstream call. */
  @IsInt()
  @Min(100)
  @Max(60000)
  UPSTREAM_TIMEOUT_MS: number = 5000;

  /** Extra attempts for idempotent calls only (GET, or POST with a key). */
  @IsInt()
  @Min(0)
  @Max(5)
  UPSTREAM_RETRIES: number = 2;

  @IsInt()
  @Min(1)
  @Max(100)
  BREAKER_FAILURES: number = 5;

  @IsInt()
  @Min(100)
  @Max(300000)
  BREAKER_OPEN_MS: number = 10000;

  /** Comma-separated browser origins: CORS allow-list AND CSRF Origin check. */
  @IsString()
  @IsNotEmpty()
  CORS_ORIGINS!: string;

  /**
   * `Secure` cookie flag. A string: implicit conversion would turn the text
   * "false" into true. Required to be 'true' in production.
   */
  @IsIn(['true', 'false'])
  COOKIE_SECURE: string = 'false';

  /** Number of reverse proxies in front (for the client IP); 0 = none. */
  @IsInt()
  @Min(0)
  @Max(10)
  TRUST_PROXY_HOPS: number = 0;

  /** Redis for rate limits (required in production). */
  @ValidateIf(
    (o: EnvironmentVariables) =>
      process.env.NODE_ENV === 'production' || o.REDIS_HOST !== '',
  )
  @IsString()
  @IsNotEmpty()
  REDIS_HOST: string = '';

  @IsInt()
  @Min(1)
  @Max(65535)
  REDIS_PORT: number = 6379;

  /** Never in `.env.example`: compose passes it from the root `.env`. */
  @IsString()
  REDIS_PASSWORD: string = '';

  @IsIn(['true', 'false'])
  RATE_LIMIT_ENABLED: string = 'true';

  /** Swagger UI at /docs. Off by default in production. */
  @IsIn(['true', 'false'])
  SWAGGER_ENABLED: string =
    process.env.NODE_ENV === 'production' ? 'false' : 'true';

  /** The BFF's OWN ticket-signing key (ADR 0011); never ledger's key. */
  @IsString()
  @IsNotEmpty()
  TICKET_PRIVATE_KEY_FILE!: string;

  /** Public keys of ledger's access-token signer (ADR 0005); never a private key. */
  @IsString()
  @IsNotEmpty()
  JWT_ACCESS_PUBLIC_KEY_FILES!: string;
}

export function validateEnv(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });
  if (errors.length > 0) {
    throw new Error(
      `Invalid environment: ${errors
        .map(
          (e) =>
            `${e.property} (${Object.values(e.constraints ?? {}).join('; ')})`,
        )
        .join(', ')}`,
    );
  }
  if (
    process.env.NODE_ENV === 'production' &&
    (validated.COOKIE_SECURE !== 'true' ||
      validated.RATE_LIMIT_ENABLED !== 'true')
  ) {
    throw new Error(
      'Invalid environment: COOKIE_SECURE and RATE_LIMIT_ENABLED must be "true" in production',
    );
  }
  // The ticket travels in the first WebSocket message: cleartext ws:// is accepted for localhost only.
  if (
    process.env.NODE_ENV === 'production' &&
    !/^(wss:\/\/|ws:\/\/(localhost|127\.0\.0\.1)[:/])/.test(
      validated.WS_PUBLIC_URL,
    )
  ) {
    throw new Error(
      'Invalid environment: WS_PUBLIC_URL must be wss:// (or ws://localhost) in production',
    );
  }
  return validated;
}

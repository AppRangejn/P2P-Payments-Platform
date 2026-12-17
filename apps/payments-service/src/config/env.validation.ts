import { Transform, plainToInstance } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  IsUrl,
  Matches,
  Max,
  Min,
  ValidateIf,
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

  /** Hard timeout of one ledger call; a timeout is an UNKNOWN outcome. */
  @IsInt()
  @Min(200)
  @Max(60000)
  LEDGER_TIMEOUT_MS: number = 5000;

  /** Consecutive transport failures that open the ledger circuit breaker. */
  @IsInt()
  @Min(1)
  @Max(100)
  LEDGER_BREAKER_THRESHOLD: number = 5;

  /** How long the breaker stays open before one probe call. */
  @IsInt()
  @Min(100)
  @Max(300000)
  LEDGER_BREAKER_OPEN_MS: number = 10000;

  /** Failed attempts of a step whose outcome is retried before giving up. */
  @IsInt()
  @Min(1)
  @Max(20)
  SAGA_MAX_ATTEMPTS: number = 5;

  /**
   * Age after which a still-open saga is "stuck": retries slow down and an
   * error is logged. Must stay far below ledger's idempotency-key retention
   * (>= 24 h), after which a retry would no longer replay.
   */
  @IsInt()
  @Min(60)
  @Max(43200)
  SAGA_MAX_AGE_SECONDS: number = 3600;

  /** Lifetime of the hold placed in ledger (ledger accepts 30..3600). */
  @IsInt()
  @Min(30)
  @Max(3600)
  HOLD_EXPIRES_SECONDS: number = 900;

  /** Runs the saga worker in this process (off for API-only instances). */
  // Implicit conversion would turn the string "false" into true, so read
  // the raw value instead of the already converted one.
  @Transform(({ obj }: { obj: Record<string, unknown> }) => {
    const raw = obj.WORKER_ENABLED;
    return raw === 'true' ? true : raw === 'false' ? false : raw;
  })
  @IsBoolean()
  WORKER_ENABLED: boolean = true;

  @IsInt()
  @Min(50)
  @Max(60000)
  WORKER_POLL_MS: number = 1000;

  /** Transfers claimed per poll and processed concurrently. */
  @IsInt()
  @Min(1)
  @Max(100)
  WORKER_BATCH: number = 10;

  /** A claim older than this is considered abandoned (crashed worker). */
  @IsInt()
  @Min(5)
  @Max(600)
  WORKER_LEASE_SECONDS: number = 30;

  /** How often the outbox relay polls; 0 turns it off (tests, no broker). */
  @IsInt()
  @Min(0)
  @Max(3600000)
  OUTBOX_RELAY_INTERVAL_MS: number = 1000;

  /** Outbox rows per published batch (one DB transaction each). */
  @IsInt()
  @Min(1)
  @Max(1000)
  OUTBOX_RELAY_BATCH_SIZE: number = 200;

  /**
   * Max wait for the broker ack of one batch. The relay transaction stays
   * open meanwhile (idle_in_transaction_session_timeout is 60 s there).
   */
  @IsInt()
  @Min(1000)
  @Max(30000)
  OUTBOX_PUBLISH_TIMEOUT_MS: number = 5000;

  /** `host:port[,host:port]`; required only while the relay is enabled. */
  @ValidateIf((o: EnvironmentVariables) => o.OUTBOX_RELAY_INTERVAL_MS > 0)
  @Matches(/^[^\s,:]+:[0-9]{1,5}(,[^\s,:]+:[0-9]{1,5})*$/, {
    message:
      'KAFKA_BROKERS must be host:port[,host:port] while the relay is on',
  })
  KAFKA_BROKERS: string = '';

  @IsString()
  @IsNotEmpty()
  KAFKA_CLIENT_ID: string = 'payments-service';

  /** Single-transfer cap in minor units of its currency; 0 = no cap. */
  @IsString()
  @Matches(/^\d{1,15}$/)
  RISK_MAX_TRANSFER_MINOR: string = '0';

  /** Comma-separated recipient emails that can never receive transfers. */
  @IsString()
  RISK_BLOCKED_RECIPIENTS: string = '';

  /** Static FX table, e.g. "USD/UAH=41.25,UAH/USD=0.0242". */
  @IsString()
  FX_RATES: string =
    'USD/UAH=41.25,UAH/USD=0.0242,USD/EUR=0.92,EUR/USD=1.087,EUR/UAH=44.8,UAH/EUR=0.0223';

  @IsInt()
  @Min(5)
  @Max(600)
  FX_QUOTE_TTL_SECONDS: number = 60;

  /** Runs the Split Bill overdue-reminder job in this process. */
  @Transform(({ obj }: { obj: Record<string, unknown> }) => {
    const raw = obj.SPLIT_REMINDERS_ENABLED;
    return raw === 'true' ? true : raw === 'false' ? false : raw;
  })
  @IsBoolean()
  SPLIT_REMINDERS_ENABLED: boolean = true;

  /** How often the reminder job looks for overdue shares. */
  @IsInt()
  @Min(50)
  @Max(3600000)
  SPLIT_REMINDER_POLL_MS: number = 30000;

  /** Gap between two reminders for the same unpaid share. */
  @IsInt()
  @Min(1)
  @Max(720)
  SPLIT_REMINDER_INTERVAL_HOURS: number = 24;

  /** Reminders per share, then silence (0 = never remind). */
  @IsInt()
  @Min(0)
  @Max(20)
  SPLIT_REMINDER_MAX: number = 3;

  /** Shares handled per poll. */
  @IsInt()
  @Min(1)
  @Max(500)
  SPLIT_REMINDER_BATCH: number = 50;

  /** How often the retention cleanup runs; 0 turns it off (tests only). */
  @IsInt()
  @Min(0)
  @Max(86400000)
  RETENTION_INTERVAL_MS: number = 3600000;

  /** How long already-published outbox rows are kept (debugging / replay aid). */
  @IsInt()
  @Min(1)
  @Max(8760)
  OUTBOX_RETENTION_HOURS: number = 168;

  /** Rows deleted per statement by the retention job. */
  @IsInt()
  @Min(1)
  @Max(10000)
  RETENTION_BATCH_SIZE: number = 1000;

  /**
   * Rate limits (ADR 0006). A string, not a boolean: with implicit conversion
   * the text "false" would become `true`. Turn off only for tests/local runs.
   */
  @IsIn(['true', 'false'])
  RATE_LIMIT_ENABLED: string = 'true';

  /** Swagger UI at /docs (no auth). Off by default in production. */
  @IsIn(['true', 'false'])
  SWAGGER_ENABLED: string =
    process.env.NODE_ENV === 'production' ? 'false' : 'true';

  /** Redis for the shared rate-limit counters; required while limits are on. */
  @ValidateIf((o: EnvironmentVariables) => o.RATE_LIMIT_ENABLED === 'true')
  @IsString()
  @IsNotEmpty()
  REDIS_HOST: string = '';

  @IsInt()
  @Min(1)
  @Max(65535)
  REDIS_PORT: number = 6379;

  /**
   * Never in `.env.example` (compose loads it: it would be a published
   * secret). Compose passes it from the root `.env` instead.
   */
  @IsString()
  REDIS_PASSWORD: string = '';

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
  // Limits are a security control: they may be switched off for tests and
  // local runs, never in a production image (Dockerfile sets NODE_ENV).
  if (
    String(config.NODE_ENV) === 'production' &&
    validated.RATE_LIMIT_ENABLED === 'false'
  ) {
    throw new Error(
      'Invalid environment: RATE_LIMIT_ENABLED=false is not allowed in production',
    );
  }
  // Cross-field rules: the hold must outlive the whole saga (with room for
  // retries), or capture could meet an already expired hold on a healthy path.
  if (validated.HOLD_EXPIRES_SECONDS <= 2 * validated.SAGA_DEADLINE_SECONDS) {
    throw new Error(
      'Invalid environment: HOLD_EXPIRES_SECONDS must be greater than 2 * SAGA_DEADLINE_SECONDS',
    );
  }
  if (validated.WORKER_LEASE_SECONDS * 1000 <= validated.LEDGER_TIMEOUT_MS) {
    throw new Error(
      'Invalid environment: WORKER_LEASE_SECONDS must exceed LEDGER_TIMEOUT_MS',
    );
  }
  return validated;
}

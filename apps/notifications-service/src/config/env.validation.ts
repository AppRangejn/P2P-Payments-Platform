import { plainToInstance } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  Matches,
  Max,
  Min,
  ValidateIf,
  validateSync,
} from 'class-validator';

const BROKERS = /^[^\s,:]+:[0-9]{1,5}(,[^\s,:]+:[0-9]{1,5})*$/;

/**
 * Environment contract of notifications-service. Validated once at startup so
 * a missing or weak setting stops the process instead of failing at runtime.
 * No secret has a code fallback; keys are file paths (mounted read-only).
 */
export class EnvironmentVariables {
  @IsInt()
  @Min(1)
  @Max(65535)
  PORT: number = 3003;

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

  /**
   * Runs the Kafka consumer in this process (off for API/WS-only instances
   * and tests). A string, not a boolean: implicit conversion would turn the
   * text "false" into true.
   */
  @IsIn(['true', 'false'])
  CONSUMER_ENABLED: string = 'true';

  /** `host:port[,host:port]`; required while the consumer is enabled. */
  @ValidateIf((o: EnvironmentVariables) => o.CONSUMER_ENABLED === 'true')
  @Matches(BROKERS, {
    message:
      'KAFKA_BROKERS must be host:port[,host:port] while the consumer is on',
  })
  KAFKA_BROKERS: string = '';

  @IsString()
  @IsNotEmpty()
  KAFKA_CLIENT_ID: string = 'notifications-service';

  /** Consumer group: instances sharing it split the partitions. */
  @IsString()
  @IsNotEmpty()
  KAFKA_GROUP_ID: string = 'notifications-service';

  /**
   * Topics consumed and the role each plays (which event contract applies).
   * Each needs a `<topic>.dlq` sibling; names are configurable so tests can
   * use private topics instead of the shared ones.
   */
  @IsString()
  @Matches(/^[a-zA-Z0-9._-]+$/)
  KAFKA_PAYMENTS_TOPIC: string = 'payments.events.v1';

  @IsString()
  @Matches(/^[a-zA-Z0-9._-]+$/)
  KAFKA_LEDGER_TOPIC: string = 'ledger.events.v1';

  /** Cap of the backoff between retries of a transient failure (never skipped). */
  @IsInt()
  @Min(100)
  @Max(300000)
  CONSUMER_RETRY_MAX_DELAY_MS: number = 30000;

  /** Redis for cross-instance fan-out of live pushes. */
  @IsString()
  REDIS_HOST: string = '';

  @IsInt()
  @Min(1)
  @Max(65535)
  REDIS_PORT: number = 6379;

  /** Never in `.env.example`: compose passes it from the root `.env`. */
  @IsString()
  REDIS_PASSWORD: string = '';

  /** Comma-separated browser origins allowed by CORS; empty = no CORS. */
  @IsString()
  CORS_ORIGINS: string = '';

  /**
   * Origins allowed to open the WebSocket (cross-site hijacking guard). A
   * request WITHOUT an Origin header (non-browser client) is accepted; it
   * still has to authenticate.
   */
  @IsString()
  WS_ALLOWED_ORIGINS: string = '';

  /**
   * Legacy login with a raw access token in the first message. Off by default
   * ('false' = tickets only, the secure default; an unset variable must not
   * quietly keep the legacy path on). A string: implicit conversion would turn
   * the text "false" into true.
   */
  @IsIn(['true', 'false'])
  WS_TOKEN_AUTH_ENABLED: string = 'false';

  /** A socket that has not authenticated by then is closed (4401). */
  @IsInt()
  @Min(500)
  @Max(60000)
  WS_AUTH_TIMEOUT_MS: number = 5000;

  @IsInt()
  @Min(1)
  @Max(100)
  WS_MAX_CONNECTIONS_PER_USER: number = 5;

  /**
   * Sockets that have not authenticated yet, per instance. Without a cap an
   * anonymous client could hold thousands of idle sockets open for the whole
   * auth timeout; extra ones are closed immediately (4429).
   */
  @IsInt()
  @Min(1)
  @Max(100000)
  WS_MAX_PENDING_SOCKETS: number = 200;

  /**
   * The same cap per remote address. Behind a reverse proxy every client
   * shares the proxy's address: raise it there (or enforce at the proxy).
   */
  @IsInt()
  @Min(1)
  @Max(100000)
  WS_MAX_PENDING_PER_IP: number = 20;

  /** Client messages allowed per 10 s window per socket. */
  @IsInt()
  @Min(1)
  @Max(1000)
  WS_MAX_MESSAGES_PER_10S: number = 20;

  /** Ping interval; a socket that misses one pong is terminated. */
  @IsInt()
  @Min(1000)
  @Max(300000)
  WS_HEARTBEAT_MS: number = 30000;

  /** Max feed rows per REST page and per `resume` replay. */
  @IsInt()
  @Min(1)
  @Max(1000)
  FEED_MAX_PAGE: number = 100;

  /** How often the retention cleanup runs; 0 turns it off (tests). */
  @IsInt()
  @Min(0)
  @Max(86400000)
  RETENTION_INTERVAL_MS: number = 3600000;

  /**
   * How long processed event ids are kept for dedupe. Must exceed Kafka's
   * retention (default 7 d) or a replayed old event would count as new.
   */
  @IsInt()
  @Min(1)
  @Max(8760)
  PROCESSED_EVENTS_RETENTION_HOURS: number = 336;

  @IsInt()
  @Min(1)
  @Max(10000)
  RETENTION_BATCH_SIZE: number = 1000;

  // Auth keys (ADR 0005): public keys only (this service never signs).
  @IsString()
  @IsNotEmpty()
  JWT_ACCESS_PUBLIC_KEY_FILES!: string;

  /**
   * Public key(s) of the BFF's WebSocket-ticket signer (ADR 0011); never a
   * private key. Required when raw-token login is off, or nobody could connect.
   */
  @ValidateIf((o: EnvironmentVariables) => o.WS_TOKEN_AUTH_ENABLED === 'false')
  @IsString()
  @IsNotEmpty()
  JWT_TICKET_PUBLIC_KEY_FILES: string = '';

  /** Swagger UI at /docs (no auth). Off by default in production. */
  @IsIn(['true', 'false'])
  SWAGGER_ENABLED: string =
    process.env.NODE_ENV === 'production' ? 'false' : 'true';
}

export function validateEnv(
  config: Record<string, unknown>,
): EnvironmentVariables {
  const validated = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(validated, { skipMissingProperties: false });
  if (errors.length > 0) {
    // Property names and constraints only, never the values (secrets).
    const details = errors
      .map(
        (e) =>
          `${e.property}: ${Object.values(e.constraints ?? {}).join(', ')}`,
      )
      .join('; ');
    throw new Error(`Invalid environment: ${details}`);
  }
  // Without Redis a push reaches only sockets on the same instance: fine for
  // one process (dev/tests), silent message loss behind a load balancer.
  if (String(config.NODE_ENV) === 'production' && validated.REDIS_HOST === '') {
    throw new Error(
      'Invalid environment: REDIS_HOST is required in production (cross-instance fan-out)',
    );
  }
  // Raw access tokens on the WebSocket are a legacy path for the pre-BFF
  // setup; a production deployment must use tickets only.
  if (
    String(config.NODE_ENV) === 'production' &&
    validated.WS_TOKEN_AUTH_ENABLED !== 'false'
  ) {
    throw new Error(
      'Invalid environment: WS_TOKEN_AUTH_ENABLED must be "false" in production (tickets only)',
    );
  }
  return validated;
}

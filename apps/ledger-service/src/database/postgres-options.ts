import { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';
import { migrations } from '../migrations';

export interface DbSettings {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
  /** Max pooled connections per instance (each in-flight money command holds one). */
  poolMax: number;
}

/** Connection options shared by the app, the migration runner and the tests. */
export function postgresOptions(db: DbSettings): PostgresConnectionOptions {
  return {
    type: 'postgres',
    host: db.host,
    port: db.port,
    username: db.username,
    password: db.password,
    database: db.database,
    migrations,
    // Schema is owned by migrations only (the starter used `synchronize`).
    synchronize: false,
    migrationsRun: false,
    // A `null`/`undefined` where-value must be an error, not "no condition"
    // (which would turn findOne({ email: undefined }) into "any user").
    invalidWhereValuesBehavior: { null: 'throw', undefined: 'throw' },
    extra: { max: db.poolMax },
  };
}

/** Reads the same variables the service uses; throws when one is missing. */
export function dbSettingsFromEnv(env: NodeJS.ProcessEnv): DbSettings {
  const need = (key: string): string => {
    const value = env[key];
    if (!value) throw new Error(`Missing required env var ${key}`);
    return value;
  };
  return {
    host: need('DATABASE_HOST'),
    port: Number(env.DATABASE_PORT ?? 5432),
    username: need('DATABASE_USER'),
    password: need('DATABASE_PASSWORD'),
    database: need('DATABASE_NAME'),
    poolMax: Number(env.DATABASE_POOL_MAX ?? 20),
  };
}

import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { dbSettingsFromEnv, postgresOptions } from './postgres-options';

// Arbitrary constant: all instances must agree on it.
const MIGRATION_LOCK_KEY = 727003;

/**
 * Applies pending migrations. Run before the app starts (compose / Dockerfile
 * CMD, `npm run migration:run` locally). A session-level advisory lock makes
 * concurrent replicas queue instead of racing on the migrations table.
 */
async function main(): Promise<void> {
  const dataSource = new DataSource(
    postgresOptions(dbSettingsFromEnv(process.env)),
  );
  await dataSource.initialize();
  // The lock lives on this runner's connection until released/closed.
  const lock = dataSource.createQueryRunner();
  try {
    await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    const applied = await dataSource.runMigrations({ transaction: 'each' });
    // eslint-disable-next-line no-console
    console.log(
      `migrations applied: ${applied.map((m) => m.name).join(', ') || 'none'}`,
    );
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    await lock.release();
    await dataSource.destroy();
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('migration failed:', err);
  process.exit(1);
});

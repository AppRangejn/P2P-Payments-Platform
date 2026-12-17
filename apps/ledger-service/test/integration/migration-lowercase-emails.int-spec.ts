import { randomUUID } from 'crypto';
import { migrations } from '../../src/migrations';
import { normalizeEmail } from '../../src/auth/normalize-email';
import { resetDatabase, testDataSource } from './helpers';

/**
 * Lower-casing of stored emails (migration 1765929600003). Review findings
 * (ultrareview): case-only duplicates used to abort the migration, so ledger
 * could not start; and SQL lower() disagrees with JS toLowerCase() outside
 * ASCII, which locked such users out. The migration must never block startup,
 * never merge or delete accounts, and must store exactly what the DTOs search.
 */
describe('Lower-casing user emails (integration)', () => {
  const LAST = migrations.length - 1; // everything but the lower-casing step

  async function run(emails: Array<[string, string]>) {
    await resetDatabase(LAST);
    const ds = testDataSource();
    await ds.initialize();
    try {
      for (const [id, email] of emails) {
        await ds.query(
          `INSERT INTO users (id, email, "passwordHash") VALUES ($1, $2, 'x')`,
          [id, email],
        );
      }
      await ds.runMigrations({ transaction: 'each' });
      const rows: Array<{ id: string; email: string }> = await ds.query(
        `SELECT id, email FROM users`,
      );
      return new Map(rows.map((r) => [r.id, r.email]));
    } finally {
      await ds.destroy();
    }
  }

  it('lower-cases mixed-case emails the same way the DTOs normalise input', async () => {
    const plain = randomUUID();
    const dotted = randomUUID();
    const after = await run([
      [plain, 'Alice@Example.com'],
      // U+0130: SQL lower() and JS toLowerCase() fold it differently.
      [dotted, 'İlker@Example.com'],
    ]);
    expect(after.get(plain)).toBe('alice@example.com');
    expect(after.get(dotted)).toBe(normalizeEmail('İlker@Example.com'));
  });

  it('does not fail on case-only duplicates: nothing is merged, deleted or renamed', async () => {
    const lower = randomUUID();
    const mixed = randomUUID();
    const mixedA = randomUUID();
    const mixedB = randomUUID();
    const after = await run([
      [lower, 'dup@example.com'],
      [mixed, 'Dup@Example.com'],
      [mixedA, 'Bob@Example.com'],
      [mixedB, 'BOB@Example.com'],
    ]);
    expect(after.size).toBe(4);
    // The already-normal row keeps the address; the clash stays as it was.
    expect(after.get(lower)).toBe('dup@example.com');
    expect(after.get(mixed)).toBe('Dup@Example.com');
    // Of two mixed-case rows exactly one claims the normal form.
    const bobs = [after.get(mixedA), after.get(mixedB)];
    expect(bobs.filter((e) => e === 'bob@example.com')).toHaveLength(1);
    expect(new Set(after.values()).size).toBe(4);
  });
});

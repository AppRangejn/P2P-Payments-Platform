/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies of a black-box service are untyped on purpose */
import { ChildProcess, execFileSync, spawn } from 'child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { DataSource } from 'typeorm';
import { api } from './helpers';

/**
 * The REAL ledger-service for end-to-end tests: its compiled build runs as a
 * child process (a separate package, so it cannot be imported; this is also
 * how it runs in production) against its own throwaway `ledger_test` database
 * on the compose ledger-db. Keys are fresh per run and shared with the
 * payments app under test: ledger signs user tokens and trusts payments'
 * service tokens, exactly the production trust setup (ADR 0005).
 *
 * Prerequisites: `docker compose up -d ledger-db payments-db` and
 * `npm ci` in apps/ledger-service (the build is made here when stale).
 */
const LEDGER_DIR = resolve(__dirname, '../../../ledger-service');
const db = {
  host: process.env.TEST_LEDGER_DATABASE_HOST ?? '127.0.0.1',
  port: Number(process.env.TEST_LEDGER_DATABASE_PORT ?? 5433),
  user: process.env.TEST_LEDGER_DATABASE_USER ?? 'ledger',
  password: process.env.TEST_LEDGER_DATABASE_PASSWORD ?? 'ledger',
  database: process.env.TEST_LEDGER_DATABASE_NAME ?? 'ledger_test',
};

function newestMtime(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    newest = Math.max(
      newest,
      entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs,
    );
  }
  return newest;
}

/** Builds ledger when dist is missing or older than its sources. */
function ensureBuilt(): void {
  const main = join(LEDGER_DIR, 'dist/main.js');
  if (
    existsSync(main) &&
    statSync(main).mtimeMs >= newestMtime(join(LEDGER_DIR, 'src'))
  ) {
    return;
  }
  execFileSync('npx', ['--no-install', 'nest', 'build'], {
    cwd: LEDGER_DIR,
    stdio: 'pipe',
  });
}

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const srv = createServer();
    srv.once('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => ok(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface LedgerUser {
  email: string;
  userId: string;
  token: string;
}

export class RealLedger {
  url = '';
  /** Direct SQL on ledger's database (assertions, admin promotion). */
  sql!: DataSource;
  /** Key material for the payments app under test. */
  keys!: { accessPublicPem: string; servicePrivatePem: string };
  private child?: ChildProcess;
  private port = 0;
  private env: Record<string, string> = {};
  private logs = '';

  async start(): Promise<void> {
    ensureBuilt();
    const access = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const service = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = (k: any, type: 'spki' | 'pkcs8') =>
      k.export({ type, format: 'pem' }).toString();
    const dir = mkdtempSync(join(tmpdir(), 'e2e-ledger-keys-'));
    const file = (name: string, content: string) => {
      const path = join(dir, name);
      writeFileSync(path, content, { mode: 0o600 });
      return path;
    };
    this.keys = {
      accessPublicPem: pem(access.publicKey, 'spki'),
      servicePrivatePem: pem(service.privateKey, 'pkcs8'),
    };
    this.port = await freePort();
    this.url = `http://127.0.0.1:${this.port}`;
    this.env = {
      PATH: process.env.PATH ?? '',
      PORT: String(this.port),
      DATABASE_HOST: db.host,
      DATABASE_PORT: String(db.port),
      DATABASE_USER: db.user,
      DATABASE_PASSWORD: db.password,
      DATABASE_NAME: db.database,
      // Registering many users from one address would trip the limits, and
      // there is no broker in the loop here: both are covered elsewhere.
      RATE_LIMIT_ENABLED: 'false',
      OUTBOX_RELAY_INTERVAL_MS: '0',
      RETENTION_INTERVAL_MS: '0',
      HOLD_EXPIRY_INTERVAL_MS: '0',
      JWT_ACCESS_PRIVATE_KEY_FILE: file(
        'access.key',
        pem(access.privateKey, 'pkcs8'),
      ),
      SERVICE_TOKEN_PUBLIC_KEY_FILES: file(
        'service.pub',
        pem(service.publicKey, 'spki'),
      ),
      JWT_REFRESH_SECRET_FILE: file(
        'refresh.secret',
        `${randomBytes(32).toString('base64url')}\n`,
      ),
    };

    await this.resetDatabase();
    execFileSync('node', ['dist/database/migrate.js'], {
      cwd: LEDGER_DIR,
      env: this.env,
      stdio: 'pipe',
    });
    await this.launch();
    this.sql = new DataSource({
      type: 'postgres',
      host: db.host,
      port: db.port,
      username: db.user,
      password: db.password,
      database: db.database,
    });
    await this.sql.initialize();
  }

  /** Starts (or restarts, same port) the ledger process and waits for it. */
  async launch(): Promise<void> {
    this.logs = '';
    const child = spawn('node', ['dist/main.js'], {
      cwd: LEDGER_DIR,
      env: this.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d) => (this.logs += String(d)));
    child.stderr?.on('data', (d) => (this.logs += String(d)));
    this.child = child;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) {
        throw new Error(`ledger exited early:\n${this.logs.slice(-2000)}`);
      }
      try {
        // Any HTTP answer (here 400/401 for an empty login) means it listens.
        await fetch(`${this.url}/auth/login`, { method: 'POST' });
        return;
      } catch {
        await sleep(100);
      }
    }
    throw new Error(`ledger did not start:\n${this.logs.slice(-2000)}`);
  }

  /** Kills the process hard: in-flight requests die, like a crash. */
  async kill(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL');
    await exited;
  }

  async stop(): Promise<void> {
    await this.kill();
    await this.sql?.destroy();
  }

  private async resetDatabase(): Promise<void> {
    // This wipes the schema: never let an env override point it at real data.
    if (!db.database.endsWith('_test')) {
      throw new Error(
        `refusing to reset database "${db.database}": name must end in _test`,
      );
    }
    const admin = new DataSource({
      type: 'postgres',
      host: db.host,
      port: db.port,
      username: db.user,
      password: db.password,
      database: 'postgres',
    });
    await admin.initialize();
    try {
      const rows: unknown[] = await admin.query(
        'SELECT 1 FROM pg_database WHERE datname = $1',
        [db.database],
      );
      if (rows.length === 0) {
        await admin.query(`CREATE DATABASE "${db.database.replace(/"/g, '')}"`);
      }
    } finally {
      await admin.destroy();
    }
    const ds = new DataSource({
      type: 'postgres',
      host: db.host,
      port: db.port,
      username: db.user,
      password: db.password,
      database: db.database,
    });
    await ds.initialize();
    try {
      await ds.query('DROP SCHEMA public CASCADE');
      await ds.query('CREATE SCHEMA public');
    } finally {
      await ds.destroy();
    }
  }

  // --- helpers that talk to ledger like a client would ---

  async register(label = 'user'): Promise<LedgerUser> {
    const email = `${label}-${randomUUID()}@example.com`;
    const res = await api(this.url, 'POST', '/auth/register', undefined, {
      email,
      password: 'password123',
    });
    if (res.status !== 201) {
      throw new Error(
        `register failed: ${res.status} ${JSON.stringify(res.body)}`,
      );
    }
    const [{ id }] = await this.sql.query(
      'SELECT id FROM users WHERE email = $1',
      [email],
    );
    return { email, userId: id, token: res.body.accessToken };
  }

  /** Creates the user's wallet and funds it (amount in major units). */
  async wallet(
    user: LedgerUser,
    currency = 'USD',
    deposit?: string,
  ): Promise<string> {
    const created = await api(this.url, 'POST', '/wallets', user.token, {
      currency,
    });
    if (created.status !== 201) {
      throw new Error(`wallet failed: ${created.status}`);
    }
    if (deposit) {
      const dep = await api(
        this.url,
        'POST',
        `/wallets/${created.body.id}/deposit`,
        user.token,
        { amount: deposit },
      );
      if (dep.status !== 201) throw new Error(`deposit failed: ${dep.status}`);
    }
    return created.body.id;
  }

  /** Wallet as the owner sees it: posted and available balance. */
  async balance(
    user: LedgerUser,
    walletId: string,
  ): Promise<{ balance: string; available: string }> {
    const res = await api(this.url, 'GET', `/wallets/${walletId}`, user.token);
    if (res.status !== 200) throw new Error(`balance failed: ${res.status}`);
    return { balance: res.body.balance, available: res.body.available };
  }

  /** Admin reconciliation: rebuilds every account from events (§ invariant 2). */
  async reconciliation(): Promise<any> {
    const email = `admin-${randomUUID()}@example.com`;
    await api(this.url, 'POST', '/auth/register', undefined, {
      email,
      password: 'password123',
    });
    await this.sql.query(`UPDATE users SET role = 'admin' WHERE email = $1`, [
      email,
    ]);
    // The role travels in the token: log in again after promotion.
    const login = await api(this.url, 'POST', '/auth/login', undefined, {
      email,
      password: 'password123',
    });
    const res = await api(
      this.url,
      'GET',
      '/admin/v1/reconciliation',
      login.body.accessToken,
    );
    if (res.status !== 200) {
      throw new Error(`reconciliation failed: ${res.status}`);
    }
    return res.body;
  }
}

// One-shot key provisioning for local docker compose (ADR 0005).
//
// Creates the ES256 (P-256) key pairs the services need, only if they are
// missing, in the `auth-keys` volume:
//
//   ledger/access.key     private, signs access tokens      (ledger only)
//   payments/service.key  private, signs service tokens     (payments only)
//   public/access.pub     verifies access tokens            (every service)
//   public/service.pub    verifies payments service tokens  (ledger)
//   ledger/refresh.secret HS256 secret of refresh tokens     (ledger only)
//   bff/ticket.key        private, signs WebSocket tickets   (bff only)
//   public/ticket.pub     verifies WebSocket tickets         (notifications)
//
// Each service mounts only its own private subdirectory plus `public/`, so a
// compromised service never sees another service's private key. Re-running is
// a no-op, so keys (and therefore issued tokens) survive restarts.
// Uses only node:crypto: no network or package install at startup.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.env.KEYS_DIR ?? '/keys';
// uid/gid of the `node` user the app images run as.
const APP_UID = Number(process.env.APP_UID ?? 1000);
const APP_GID = Number(process.env.APP_GID ?? 1000);

// In the container this runs as root and hands the files to the app user;
// run locally as a normal user, the files simply stay owned by that user.
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const own = (path) => {
  if (IS_ROOT) chownSync(path, APP_UID, APP_GID);
};

function ensureDir(path, mode) {
  mkdirSync(path, { recursive: true });
  own(path);
  // A non-root owner needs write access to create the files first.
  chmodSync(path, IS_ROOT ? mode : 0o700);
}

// Write to a temp name, then rename: a crash never leaves a half-written key.
function writeAtomic(path, content, mode) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content, { mode });
  own(tmp);
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

function ensurePair(privatePath, publicPath) {
  let created = false;
  if (!existsSync(privatePath)) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    writeAtomic(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }), 0o400);
    created = true;
  }
  // The public half is always re-derived from the private key, so the two
  // can never drift apart (e.g. after a partially restored volume).
  const publicPem = createPublicKey(createPrivateKey(readFileSync(privatePath)))
    .export({ type: 'spki', format: 'pem' });
  writeAtomic(publicPath, publicPem, 0o444);
  console.log(`${created ? 'created' : 'kept'} ${privatePath}`);
}

ensureDir(join(ROOT, 'ledger'), 0o500);
ensureDir(join(ROOT, 'payments'), 0o500);
ensureDir(join(ROOT, 'bff'), 0o500);
ensureDir(join(ROOT, 'public'), 0o555);
// This script runs as root, which bypasses the 0500 directory mode; the app
// user (uid 1000) can only read.
ensurePair(join(ROOT, 'ledger', 'access.key'), join(ROOT, 'public', 'access.pub'));
ensurePair(join(ROOT, 'payments', 'service.key'), join(ROOT, 'public', 'service.pub'));
ensurePair(join(ROOT, 'bff', 'ticket.key'), join(ROOT, 'public', 'ticket.pub'));

// 48 random bytes (384 bits): refresh tokens are signed with it, and only
// ledger reads it. Never a value from an example file.
const refreshSecret = join(ROOT, 'ledger', 'refresh.secret');
if (!existsSync(refreshSecret)) {
  writeAtomic(refreshSecret, `${randomBytes(48).toString('base64url')}\n`, 0o400);
  console.log(`created ${refreshSecret}`);
} else {
  console.log(`kept ${refreshSecret}`);
}

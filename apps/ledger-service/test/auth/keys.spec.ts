import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  assertDisjoint,
  KeyConfigError,
  loadSecretFile,
  loadPublicKeys,
  loadSigningKey,
  parsePrivateKey,
  parsePublicKey,
  splitPaths,
} from '../../src/auth/keys';
import { generateTestKeyPair } from '../support/keys';

/** ADR 0005: bad key material must stop the service at startup. */
describe('auth key loading', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keys-spec-'));
  const file = (name: string, content: string) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };

  it('loads a P-256 private key and derives a stable kid', () => {
    const pair = generateTestKeyPair();
    const signing = loadSigningKey(file('ok.key', pair.privatePem), 'TEST');
    expect(signing.kid).toBe(pair.kid);
    expect(signing.kid).toMatch(/^[A-Za-z0-9_-]{43}$/); // base64url SHA-256
    expect(signing.publicKey.equals(pair.publicKey)).toBe(true);
  });

  it('rejects a key on another curve', () => {
    const p384 = generateTestKeyPair('secp384r1');
    expect(() => parsePrivateKey(p384.privatePem, 'TEST')).toThrow(/P-256/);
    expect(() => parsePublicKey(p384.publicPem, 'TEST')).toThrow(/P-256/);
  });

  it('rejects a private key where a public key is expected', () => {
    const pair = generateTestKeyPair();
    expect(() => parsePublicKey(pair.privatePem, 'TEST')).toThrow(
      /expected a public key/,
    );
  });

  it('rejects garbage and missing files without echoing their contents', () => {
    const secretLooking = 'not-a-key-but-maybe-a-secret-value';
    expect(() => parsePrivateKey(secretLooking, 'TEST')).toThrow(
      KeyConfigError,
    );
    try {
      parsePrivateKey(secretLooking, 'TEST');
    } catch (e) {
      expect((e as Error).message).not.toContain(secretLooking);
    }
    expect(() => loadSigningKey(join(dir, 'missing.key'), 'TEST')).toThrow(
      /cannot read key file/,
    );
  });

  it('builds a kid → key set for rotation and refuses an empty set', () => {
    const a = generateTestKeyPair();
    const b = generateTestKeyPair();
    const keys = loadPublicKeys(
      splitPaths(
        ` ${file('a.pub', a.publicPem)}, ,${file('b.pub', b.publicPem)}`,
      ),
      'TEST',
    );
    expect([...keys.keys()].sort()).toEqual([a.kid, b.kid].sort());
    expect(() => loadPublicKeys([], 'TEST')).toThrow(/at least one/);
  });

  it('reads a secret file and refuses a short one', () => {
    expect(loadSecretFile(file('ok.secret', `${'s'.repeat(40)}\n`), 'TEST')).toBe('s'.repeat(40));
    expect(() => loadSecretFile(file('short.secret', 'change-me'), 'TEST')).toThrow(/at least 32/);
  });

  it('refuses the same public key for access and service tokens', () => {
    const a = generateTestKeyPair();
    const b = generateTestKeyPair();
    const set = (...pairs: Array<typeof a>) => new Map(pairs.map((p) => [p.kid, p.publicKey]));
    expect(() => assertDisjoint(set(a), set(b), 'TEST')).not.toThrow();
    expect(() => assertDisjoint(set(a, b), set(b), 'TEST')).toThrow(/configured twice/);
  });
});

import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { KeyConfigError, loadSigningKey } from '../../src/auth/keys';

const dir = mkdtempSync(join(tmpdir(), 'bff-keys-spec-'));
const write = (name: string, content: string) => {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
};
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = (k: { export(o: object): string | Buffer }, type: string) =>
  k.export({ type, format: 'pem' }).toString();

describe('loadSigningKey', () => {
  it('loads an EC P-256 private key and derives a stable kid', () => {
    const path = write('ok.key', pem(ec.privateKey, 'pkcs8'));
    const a = loadSigningKey(path, 'T');
    expect(a.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loadSigningKey(path, 'T').kid).toBe(a.kid);
  });

  it.each([
    ['a missing file', () => join(dir, 'nope.key')],
    ['garbage', () => write('garbage.key', 'not a key')],
    ['a PUBLIC key', () => write('pub.key', pem(ec.publicKey, 'spki'))],
    [
      'a P-384 key',
      () =>
        write(
          'p384.key',
          pem(
            generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey,
            'pkcs8',
          ),
        ),
    ],
    [
      'an RSA key',
      () =>
        write(
          'rsa.key',
          pem(
            generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey,
            'pkcs8',
          ),
        ),
    ],
  ])('refuses %s with an error naming the label, not the key', (_n, make) => {
    const path = make();
    expect(() => loadSigningKey(path, 'TICKET_PRIVATE_KEY_FILE')).toThrow(
      KeyConfigError,
    );
    try {
      loadSigningKey(path, 'TICKET_PRIVATE_KEY_FILE');
    } catch (e) {
      expect((e as Error).message).toContain('TICKET_PRIVATE_KEY_FILE');
      expect((e as Error).message).not.toContain('BEGIN');
    }
  });
});

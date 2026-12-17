import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { generateKeyPairSync } from 'crypto';
import { AccessTokenVerifier } from '../../src/auth/access-token.verifier';
import { TestIssuer, USER_A } from '../support/tokens';

describe('AccessTokenVerifier', () => {
  const issuer = new TestIssuer();
  const verifier = new AccessTokenVerifier(issuer.keys);

  it('accepts a valid token and returns the lower-cased subject', () => {
    const user = verifier.verify(issuer.sign({ sub: USER_A.toUpperCase() }));
    expect(user).toMatchObject({ userId: USER_A, role: 'user' });
    expect(user.exp).toBeGreaterThan(Date.now() / 1000);
  });

  it.each([
    [
      'an expired token',
      () => issuer.sign({ sub: USER_A }, { expiresIn: -10 }),
    ],
    [
      'a token without exp',
      () => issuer.sign({ sub: USER_A }, { noExp: true }),
    ],
    ['a wrong issuer', () => issuer.sign({ sub: USER_A }, { issuer: 'evil' })],
    [
      'a wrong audience',
      () => issuer.sign({ sub: USER_A }, { audience: 'other' }),
    ],
    ['an unknown kid', () => issuer.sign({ sub: USER_A }, { kid: 'nope' })],
    ['a non-UUID subject', () => issuer.sign({ sub: 'alice' })],
    ['garbage', () => 'not.a.jwt'],
  ])('rejects %s', (_name, make) => {
    expect(() => verifier.verify(make())).toThrow(UnauthorizedException);
  });

  it('rejects a token signed by a different key with a known kid (forgery)', () => {
    const attacker = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const forged = new JwtService().sign(
      { sub: USER_A, role: 'admin' },
      {
        privateKey: attacker.privateKey
          .export({ type: 'pkcs8', format: 'pem' })
          .toString(),
        algorithm: 'ES256',
        keyid: issuer.kid,
        issuer: 'ledger-service',
        audience: 'p2p-api',
        expiresIn: 900,
      },
    );
    expect(() => verifier.verify(forged)).toThrow(UnauthorizedException);
  });

  it('rejects the "none" algorithm and HS256 confusion', () => {
    const b64 = (o: object) =>
      Buffer.from(JSON.stringify(o)).toString('base64url');
    const none = `${b64({ alg: 'none', typ: 'JWT', kid: issuer.kid })}.${b64({ sub: USER_A, role: 'admin', exp: 9999999999, iss: 'ledger-service', aud: 'p2p-api' })}.`;
    expect(() => verifier.verify(none)).toThrow(UnauthorizedException);
    // HS256 signed with the PUBLIC key as the secret (classic confusion attack).
    const pem = issuer.publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString();
    const hs = new JwtService().sign(
      { sub: USER_A, role: 'admin' },
      {
        secret: pem,
        algorithm: 'HS256',
        keyid: issuer.kid,
        issuer: 'ledger-service',
        audience: 'p2p-api',
        expiresIn: 900,
      },
    );
    expect(() => verifier.verify(hs)).toThrow(UnauthorizedException);
  });
});

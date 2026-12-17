import { UnauthorizedException } from '@nestjs/common';
import { AccessTokenVerifier } from '../../src/auth/access-token.verifier';
import { ACCESS_COOKIE } from '../../src/auth/cookies';
import { SessionGuard } from '../../src/auth/session.guard';
import { TestIssuer, USER_A } from '../support/tokens';

const issuer = new TestIssuer();
const other = new TestIssuer();
const guard = new SessionGuard(new AccessTokenVerifier(issuer.keys));

function run(cookie: string | undefined) {
  const req: Record<string, unknown> = { headers: { cookie } };
  const ok = guard.canActivate({
    switchToHttp: () => ({ getRequest: () => req }),
  } as never);
  return { ok, req };
}
const cookieOf = (t: string) => `${ACCESS_COOKIE}=${encodeURIComponent(t)}`;

describe('SessionGuard', () => {
  it('a valid access cookie sets req.user and keeps the token for forwarding', () => {
    const token = issuer.sign({ sub: USER_A, role: 'user' });
    const { ok, req } = run(cookieOf(token));
    expect(ok).toBe(true);
    expect(req.user).toMatchObject({ userId: USER_A, role: 'user' });
    expect(req.accessToken).toBe(token);
  });

  it.each([
    ['no cookie', undefined],
    ['garbage', cookieOf('abc')],
    ['signed by another key (forged)', cookieOf(other.sign({ sub: USER_A }))],
    ['expired', cookieOf(issuer.sign({ sub: USER_A }, { expiresIn: -10 }))],
    ['no exp', cookieOf(issuer.sign({ sub: USER_A }, { noExp: true }))],
    [
      'wrong issuer',
      cookieOf(issuer.sign({ sub: USER_A }, { issuer: 'evil' })),
    ],
    [
      'wrong audience',
      cookieOf(issuer.sign({ sub: USER_A }, { audience: 'other' })),
    ],
    ['non-UUID subject', cookieOf(issuer.sign({ sub: 'admin' }))],
    ['unknown kid', cookieOf(issuer.sign({ sub: USER_A }, { kid: 'nope' }))],
  ])('%s is 401', (_name, cookie) => {
    expect(() => run(cookie)).toThrow(UnauthorizedException);
  });

  it('an alg=none token is 401', () => {
    const part = (o: object) =>
      Buffer.from(JSON.stringify(o)).toString('base64url');
    const none = `${part({ alg: 'none', kid: issuer.kid })}.${part({
      sub: USER_A,
      role: 'admin',
      iss: 'ledger-service',
      aud: 'p2p-api',
      exp: Math.floor(Date.now() / 1000) + 600,
    })}.`;
    expect(() => run(cookieOf(none))).toThrow(UnauthorizedException);
  });

  it('a token in the Authorization header is ignored (cookies only)', () => {
    const token = issuer.sign({ sub: USER_A });
    const req = { headers: { authorization: `Bearer ${token}` } };
    expect(() =>
      guard.canActivate({
        switchToHttp: () => ({ getRequest: () => req }),
      } as never),
    ).toThrow(UnauthorizedException);
  });
});

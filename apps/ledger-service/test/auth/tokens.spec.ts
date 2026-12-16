import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from '../../src/auth/auth.service';
import { User } from '../../src/auth/entities/user.entity';
import { ACCESS_TOKEN, REFRESH_TOKEN } from '../../src/auth/token-keys';
import { testKeyMaterial } from '../support/keys';

/**
 * Token profiles of ADR 0005, checked on what AuthService really issues.
 * Verification of access tokens by the HTTP guard is covered by
 * test/integration/auth-tokens.int-spec.ts.
 */
describe('AuthService token profiles', () => {
  const jwt = new JwtService();
  const keys = testKeyMaterial();
  const user: User = {
    id: '6f1d3c55-9a8b-4f7e-8f4c-1d2b3a4c5d6e',
    email: 'a@example.com',
    passwordHash: 'x',
    refreshTokenHash: null,
    role: 'user',
    wallets: [],
  };
  const users = {
    findOne: jest.fn(async () => user),
    save: jest.fn(async (u: User) => u),
  };
  const service = new AuthService(users as never, jwt, keys);

  async function issue() {
    // issueTokens is private; calling it directly skips password hashing,
    // which is irrelevant to the token format under test.
    return (
      service as unknown as {
        issueTokens(
          u: User,
        ): Promise<{ accessToken: string; refreshToken: string }>;
      }
    ).issueTokens(user);
  }

  it('signs access tokens with ES256, kid, issuer, audience and expiry', async () => {
    const { accessToken } = await issue();
    const decoded = jwt.decode<{
      header: Record<string, unknown>;
      payload: Record<string, unknown>;
    }>(accessToken, { complete: true });
    expect(decoded.header).toMatchObject({
      alg: 'ES256',
      kid: keys.signing.kid,
    });
    expect(decoded.payload).toMatchObject({
      sub: user.id,
      role: 'user',
      iss: ACCESS_TOKEN.issuer,
      aud: ACCESS_TOKEN.audience,
    });
    expect(typeof decoded.payload.exp).toBe('number');
    // Verifiable with the public key alone (what other services hold).
    expect(() =>
      jwt.verify(accessToken, {
        publicKey: keys.signing.publicKey.export({
          type: 'spki',
          format: 'pem',
        }),
        algorithms: ['ES256'],
        issuer: ACCESS_TOKEN.issuer,
        audience: ACCESS_TOKEN.audience,
      }),
    ).not.toThrow();
  });

  it('issues unique refresh tokens and accepts its own on refresh', async () => {
    const first = await issue();
    const second = await issue();
    expect(first.refreshToken).not.toBe(second.refreshToken);
    // bcrypt hash of the latest refresh token is stored by issueTokens.
    const refreshed = await service.refresh(second.refreshToken);
    expect(refreshed.accessToken).toBeDefined();
  });

  it('rejects an access token used as a refresh token', async () => {
    const { accessToken } = await issue();
    await expect(service.refresh(accessToken)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects a refresh token with the right secret but no audience/issuer', async () => {
    await issue();
    const forged = jwt.sign(
      { sub: user.id },
      { secret: keys.refreshSecret, algorithm: 'HS256', expiresIn: '1h' },
    );
    await expect(service.refresh(forged)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects a refresh token signed with another algorithm', async () => {
    await issue();
    const forged = jwt.sign(
      { sub: user.id },
      {
        privateKey: keys.signing.privateKey,
        algorithm: 'ES256',
        issuer: REFRESH_TOKEN.issuer,
        audience: REFRESH_TOKEN.audience,
        expiresIn: '1h',
      },
    );
    await expect(service.refresh(forged)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});

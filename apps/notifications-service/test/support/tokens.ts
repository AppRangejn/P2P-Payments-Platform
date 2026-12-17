import { randomBytes } from 'crypto';
import { generateKeyPairSync, KeyObject } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { keyId, PublicKeySet } from '../../src/auth/keys';

/** A throwaway ES256 key pair + signer, like ledger's token issuer (ADR 0005). */
export class TestIssuer {
  readonly publicKey: KeyObject;
  readonly privateKey: KeyObject;
  readonly kid: string;
  private readonly jwt = new JwtService();

  constructor() {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    this.publicKey = pair.publicKey;
    this.privateKey = pair.privateKey;
    this.kid = keyId(this.publicKey);
  }

  get keys(): PublicKeySet {
    return new Map([[this.kid, this.publicKey]]);
  }

  sign(
    claims: Record<string, unknown> = {},
    options: {
      expiresIn?: number | string;
      issuer?: string;
      audience?: string;
      kid?: string;
      noExp?: boolean;
    } = {},
  ): string {
    const pem = this.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    return this.jwt.sign(
      { role: 'user', ...claims },
      {
        privateKey: pem,
        algorithm: 'ES256',
        keyid: options.kid ?? this.kid,
        issuer: options.issuer ?? 'ledger-service',
        audience: options.audience ?? 'p2p-api',
        ...(options.noExp ? {} : { expiresIn: options.expiresIn ?? 900 }),
      },
    );
  }
}

export const USER_A = '11111111-1111-4111-8111-111111111111';
export const USER_B = '22222222-2222-4222-8222-222222222222';
export const USER_C = '33333333-3333-4333-8333-333333333333';

/** A BFF-style WebSocket ticket (ADR 0011): own issuer/audience, `jti`, `sessionExp`. */
export function signTicket(
  issuer: TestIssuer,
  userId: string,
  options: {
    jti?: string;
    sessionExpIn?: number;
    expiresIn?: number;
    audience?: string;
    issuer?: string;
    role?: string;
    kid?: string;
  } = {},
): string {
  return issuer.sign(
    {
      sub: userId,
      role: options.role ?? 'user',
      jti: options.jti ?? randomBytes(16).toString('base64url'),
      sessionExp: Math.floor(Date.now() / 1000) + (options.sessionExpIn ?? 900),
    },
    {
      expiresIn: options.expiresIn ?? 30,
      issuer: options.issuer ?? 'bff',
      audience: options.audience ?? 'notifications-ws',
      kid: options.kid,
    },
  );
}

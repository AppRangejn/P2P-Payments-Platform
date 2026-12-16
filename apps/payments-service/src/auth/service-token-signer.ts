import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { SERVICE_TOKEN, TOKEN_KEYS, TokenKeyMaterial } from './token-keys';

/**
 * Signs the short-lived token payments-service presents to ledger's internal
 * API (ADR 0005). `act.sub` names the user the saga acts for: ledger, not
 * payments, decides whether that user may touch the account. A fresh token
 * per call keeps the lifetime at 60 s, so a leaked one is useless soon, and
 * saga workers need no user session (the user's own token may be long gone).
 */
@Injectable()
export class ServiceTokenSigner {
  private readonly jwt = new JwtService();
  private readonly privateKeyPem: string;
  private readonly kid: string;

  constructor(@Inject(TOKEN_KEYS) keys: TokenKeyMaterial) {
    this.privateKeyPem = keys.serviceSigning.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    this.kid = keys.serviceSigning.kid;
  }

  /** `userId` must come from the persisted transfer owner, never from input. */
  sign(userId: string): string {
    return this.jwt.sign(
      { act: { sub: userId }, jti: randomUUID() },
      {
        privateKey: this.privateKeyPem,
        algorithm: SERVICE_TOKEN.algorithm,
        issuer: SERVICE_TOKEN.issuer,
        audience: SERVICE_TOKEN.audience,
        subject: SERVICE_TOKEN.subject,
        expiresIn: SERVICE_TOKEN.ttlSeconds,
        keyid: this.kid,
      },
    );
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'crypto';
import { AuthUser } from '../auth/access-token.verifier';
import { SigningKey, TOKEN_ALGORITHM, loadSigningKey } from '../auth/keys';

/**
 * WebSocket ticket profile (ADR 0011); keep equal to
 * notifications-service/src/auth/ticket.verifier.ts. The ticket is NOT an
 * access token: different key, issuer and audience, so it cannot be replayed
 * against the REST APIs, and an access token cannot open the WebSocket once
 * raw-token login is off.
 */
export const WS_TICKET = {
  algorithm: TOKEN_ALGORITHM,
  issuer: 'bff',
  audience: 'notifications-ws',
} as const;

export const TICKET_KEY = Symbol('TICKET_KEY');

export function ticketKeyFromConfig(config: ConfigService): SigningKey {
  return loadSigningKey(
    config.getOrThrow<string>('TICKET_PRIVATE_KEY_FILE'),
    'TICKET_PRIVATE_KEY_FILE',
  );
}

export interface IssuedTicket {
  ticket: string;
  /** ISO 8601: connect before this, the ticket is single use. */
  expiresAt: string;
}

@Injectable()
export class TicketSigner {
  private readonly jwt = new JwtService();
  private readonly pem: string;
  private readonly ttl: number;

  constructor(
    @Inject(TICKET_KEY) private readonly key: SigningKey,
    config: ConfigService,
  ) {
    this.pem = key.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    this.ttl = Number(config.get('TICKET_TTL_SECONDS') ?? 30);
  }

  /**
   * `user` is the verified session (from the access-token cookie). The ticket
   * carries the subject, role and the session expiry (the socket is closed
   * then), but never the access token itself.
   */
  issue(user: AuthUser, now = Date.now()): IssuedTicket {
    const ticket = this.jwt.sign(
      {
        role: user.role,
        sessionExp: user.exp,
        // 128 random bits: single-use id consumed by notifications.
        jti: randomBytes(16).toString('base64url'),
      },
      {
        privateKey: this.pem,
        algorithm: WS_TICKET.algorithm,
        issuer: WS_TICKET.issuer,
        audience: WS_TICKET.audience,
        subject: user.userId,
        expiresIn: this.ttl,
        keyid: this.key.kid,
        // `iat` is set from the signer's clock by jsonwebtoken.
      },
    );
    return {
      ticket,
      expiresAt: new Date(now + this.ttl * 1000).toISOString(),
    };
  }
}

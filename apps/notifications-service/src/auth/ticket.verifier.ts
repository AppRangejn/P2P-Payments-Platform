import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  PublicKeySet,
  TOKEN_ALGORITHM,
  loadPublicKeys,
  splitPaths,
} from './keys';
import { AuthUser } from './access-token.verifier';

/**
 * WebSocket ticket profile (ADR 0011); keep equal to
 * bff/src/realtime/ticket.signer.ts. Algorithm, issuer and audience are pinned
 * here, never taken from the token. The ticket is signed by the BFF with its
 * OWN key (not ledger's), so an access token can never pass as a ticket and a
 * ticket can never pass as an access token (different issuer and audience).
 */
export const WS_TICKET = {
  algorithm: TOKEN_ALGORITHM,
  issuer: 'bff',
  audience: 'notifications-ws',
  /** A ticket is single use and short lived; refuse anything longer-lived. */
  maxLifetimeSeconds: 60,
} as const;

/** Injection token for the BFF ticket public keys. */
export const TICKET_KEYS = Symbol('TICKET_KEYS');

/** Empty list = ticket authentication is off (no key, nothing verifies). */
export function ticketKeysFromConfig(config: ConfigService): PublicKeySet {
  const paths = splitPaths(config.get<string>('JWT_TICKET_PUBLIC_KEY_FILES'));
  return paths.length === 0
    ? new Map()
    : loadPublicKeys(paths, 'JWT_TICKET_PUBLIC_KEY_FILES');
}

export interface VerifiedTicket {
  user: AuthUser;
  /** Single-use id; the caller must consume it (TicketStore) before trusting the ticket. */
  jti: string;
  /** Seconds until the ticket itself expires (for the consumed-marker TTL). */
  ticketExp: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JTI = /^[A-Za-z0-9_-]{16,64}$/;
/** The socket may never outlive the user's session by more than a day. */
const MAX_SESSION_AHEAD_SECONDS = 24 * 3600;

@Injectable()
export class TicketVerifier {
  private readonly jwt = new JwtService();
  private readonly pems: ReadonlyMap<string, string>;

  constructor(@Inject(TICKET_KEYS) keys: PublicKeySet) {
    this.pems = new Map(
      [...keys].map(([kid, key]) => [
        kid,
        key.export({ type: 'spki', format: 'pem' }).toString(),
      ]),
    );
  }

  get enabled(): boolean {
    return this.pems.size > 0;
  }

  /** Signature and claims only; replay protection is the TicketStore's job. */
  verify(
    rawTicket: string,
    nowSeconds = Math.floor(Date.now() / 1000),
  ): VerifiedTicket {
    const kid = this.kidOf(rawTicket);
    const pem = kid === undefined ? undefined : this.pems.get(kid);
    if (pem === undefined) throw new UnauthorizedException();
    let p: Record<string, unknown>;
    try {
      p = this.jwt.verify(rawTicket, {
        publicKey: pem,
        algorithms: [WS_TICKET.algorithm],
        issuer: WS_TICKET.issuer,
        audience: WS_TICKET.audience,
      });
    } catch {
      throw new UnauthorizedException();
    }
    const { sub, role, exp, iat, jti, sessionExp } = p;
    if (
      typeof sub !== 'string' ||
      !UUID.test(sub) ||
      typeof role !== 'string' ||
      typeof exp !== 'number' ||
      typeof iat !== 'number' ||
      exp - iat > WS_TICKET.maxLifetimeSeconds ||
      typeof jti !== 'string' ||
      !JTI.test(jti) ||
      typeof sessionExp !== 'number' ||
      sessionExp <= nowSeconds
    ) {
      throw new UnauthorizedException();
    }
    return {
      user: {
        userId: sub.toLowerCase(),
        role,
        exp: Math.min(sessionExp, nowSeconds + MAX_SESSION_AHEAD_SECONDS),
      },
      jti,
      ticketExp: exp,
    };
  }

  private kidOf(raw: string): string | undefined {
    try {
      const kid = this.jwt.decode<{ header?: { kid?: unknown } } | null>(raw, {
        complete: true,
      })?.header?.kid;
      return typeof kid === 'string' ? kid : undefined;
    } catch {
      return undefined;
    }
  }
}

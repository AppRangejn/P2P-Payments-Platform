import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { TicketSigner } from '../../src/realtime/ticket.signer';
import { TestIssuer, USER_A } from '../support/tokens';

const key = new TestIssuer();
const jwt = new JwtService();
const signer = new TicketSigner(
  { kid: key.kid, privateKey: key.privateKey },
  new ConfigService({ TICKET_TTL_SECONDS: 30 }),
);
const user = {
  userId: USER_A,
  role: 'user',
  exp: Math.floor(Date.now() / 1000) + 600,
};
const pem = key.publicKey.export({ type: 'spki', format: 'pem' }).toString();

describe('TicketSigner', () => {
  it('issues a short-lived ES256 ticket with its own issuer and audience', () => {
    const { ticket, expiresAt } = signer.issue(user);
    const claims = jwt.verify(ticket, {
      publicKey: pem,
      algorithms: ['ES256'],
      issuer: 'bff',
      audience: 'notifications-ws',
    });
    expect(claims).toMatchObject({
      sub: USER_A,
      role: 'user',
      sessionExp: user.exp,
    });
    expect(claims.exp - claims.iat).toBe(30);
    expect(jwt.decode(ticket, { complete: true })?.header.kid).toBe(key.kid);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('never embeds the access token or any refresh data', () => {
    const claims = jwt.decode(signer.issue(user).ticket) as Record<
      string,
      unknown
    >;
    expect(Object.keys(claims).sort()).toEqual(
      ['aud', 'exp', 'iat', 'iss', 'jti', 'role', 'sessionExp', 'sub'].sort(),
    );
  });

  it('every ticket has a fresh 128-bit jti (single-use id)', () => {
    const ids = new Set(
      Array.from(
        { length: 50 },
        () => (jwt.decode(signer.issue(user).ticket) as { jti: string }).jti,
      ),
    );
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it('is not accepted as an access token (other issuer and audience)', () => {
    const { ticket } = signer.issue(user);
    expect(() =>
      jwt.verify(ticket, {
        publicKey: pem,
        algorithms: ['ES256'],
        issuer: 'ledger-service',
        audience: 'p2p-api',
      }),
    ).toThrow();
  });
});

import { UnauthorizedException } from '@nestjs/common';
import { TicketVerifier } from '../../src/auth/ticket.verifier';
import { LocalTicketStore } from '../../src/realtime/ticket-store';
import { TestIssuer, USER_A, signTicket } from '../support/tokens';

const bff = new TestIssuer();

describe('TicketVerifier', () => {
  it('returns the user, the jti and caps the socket lifetime at the session', () => {
    const v = new TicketVerifier(bff.keys);
    const out = v.verify(
      signTicket(bff, USER_A, { jti: 'abcdefghijklmnop', sessionExpIn: 600 }),
    );
    expect(out.user).toMatchObject({ userId: USER_A, role: 'user' });
    expect(out.jti).toBe('abcdefghijklmnop');
    expect(out.user.exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(
      600,
    );
  });

  it('a far-future sessionExp is capped to a day', () => {
    const v = new TicketVerifier(bff.keys);
    const out = v.verify(
      signTicket(bff, USER_A, { sessionExpIn: 365 * 24 * 3600 }),
    );
    expect(out.user.exp - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(
      24 * 3600,
    );
  });

  it('without keys it is disabled and verifies nothing', () => {
    const v = new TicketVerifier(new Map());
    expect(v.enabled).toBe(false);
    expect(() => v.verify(signTicket(bff, USER_A))).toThrow(
      UnauthorizedException,
    );
  });

  it('an unknown kid is refused', () => {
    const v = new TicketVerifier(bff.keys);
    expect(() => v.verify(signTicket(bff, USER_A, { kid: 'nope' }))).toThrow(
      UnauthorizedException,
    );
  });
});

describe('LocalTicketStore', () => {
  it('consumes a jti exactly once, also for parallel callers', async () => {
    const store = new LocalTicketStore();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => store.consume('j1', 30)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    await expect(store.consume('j2', 30)).resolves.toBe(true);
  });
});

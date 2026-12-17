import {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  clearSessionCookies,
  maxAgeFromToken,
  parseCookies,
  setSessionCookies,
} from '../../src/auth/cookies';

function jwtWithExp(exp: number): string {
  const part = (o: object) =>
    Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'ES256' })}.${part({ exp })}.sig`;
}

describe('parseCookies', () => {
  it('parses pairs, decodes values and keeps the first duplicate', () => {
    const c = parseCookies('a=1; bff_at=x%20y; a=2; broken; =nope');
    expect(c.a).toBe('1');
    expect(c.bff_at).toBe('x y');
    expect(Object.keys(c)).toEqual(['a', 'bff_at']);
  });

  it('ignores undecodable values and oversized headers', () => {
    expect(parseCookies('a=%E0%A4%A')).toEqual({});
    expect(parseCookies('a=' + 'x'.repeat(9000))).toEqual({});
    expect(parseCookies(undefined)).toEqual({});
  });

  it('is not polluted by __proto__ cookies', () => {
    const c = parseCookies('__proto__=evil');
    expect(({} as Record<string, unknown>).evil).toBeUndefined();
    expect(Object.getPrototypeOf(c)).toBeNull();
  });
});

describe('maxAgeFromToken', () => {
  it('uses the token exp, falls back to 15 minutes for garbage or expired', () => {
    const now = 1_000_000_000_000;
    expect(maxAgeFromToken(jwtWithExp(now / 1000 + 60), now)).toBe(60_000);
    expect(maxAgeFromToken('garbage', now)).toBe(15 * 60 * 1000);
    expect(maxAgeFromToken(jwtWithExp(now / 1000 - 5), now)).toBe(
      15 * 60 * 1000,
    );
  });
});

describe('session cookies', () => {
  function fakeRes() {
    const calls: {
      name: string;
      value?: string;
      options: Record<string, unknown>;
    }[] = [];
    return {
      calls,
      cookie: (name: string, value: string, options: Record<string, unknown>) =>
        calls.push({ name, value, options }),
      clearCookie: (name: string, options: Record<string, unknown>) =>
        calls.push({ name, options }),
    };
  }
  const tokens = {
    accessToken: jwtWithExp(Date.now() / 1000 + 900),
    refreshToken: jwtWithExp(Date.now() / 1000 + 86400),
  };

  it('sets httpOnly SameSite=Strict cookies; refresh is scoped to /auth', () => {
    const res = fakeRes();
    setSessionCookies(res as never, tokens, true);
    const access = res.calls.find((c) => c.name === ACCESS_COOKIE)!;
    const refresh = res.calls.find((c) => c.name === REFRESH_COOKIE)!;
    for (const c of [access, refresh]) {
      expect(c.options).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
      });
      expect(c.options.maxAge).toBeGreaterThan(0);
    }
    expect(access.options.path).toBe('/');
    expect(refresh.options.path).toBe('/auth');
  });

  it('clears both cookies with the same scope they were set with', () => {
    const res = fakeRes();
    clearSessionCookies(res as never, false);
    expect(res.calls.map((c) => [c.name, c.options.path])).toEqual([
      [ACCESS_COOKIE, '/'],
      [REFRESH_COOKIE, '/auth'],
    ]);
  });
});

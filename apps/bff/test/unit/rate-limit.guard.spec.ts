import { HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  POLICIES,
  RateLimit,
  RateLimitGuard,
} from '../../src/rate-limit/rate-limit.guard';
import { RateLimitService } from '../../src/rate-limit/rate-limit.service';

class Dummy {
  @RateLimit(POLICIES.login)
  login() {
    return 1;
  }
  open() {
    return 1;
  }
}

@RateLimit(POLICIES.feed)
class ClassLevel {
  list() {
    return 1;
  }
}

function setup(allowed: (key: string) => boolean) {
  const hit = jest.fn(async (key: string) => ({
    allowed: allowed(key),
    retryAfterSeconds: 7,
  }));
  const guard = new RateLimitGuard(new Reflector(), {
    hit,
  } as unknown as RateLimitService);
  const headers: Record<string, string> = {};
  const run = (
    handler: () => number,
    req: Record<string, unknown>,
    cls: unknown = Dummy,
  ) =>
    guard.canActivate({
      getHandler: () => handler,
      getClass: () => cls,
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => ({
          setHeader: (n: string, v: string) => (headers[n] = v),
        }),
      }),
    } as never);
  return { hit, run, headers };
}

describe('RateLimitGuard', () => {
  it('a route without a policy is not limited', async () => {
    const { run, hit } = setup(() => false);
    await expect(run(Dummy.prototype.open, {})).resolves.toBe(true);
    expect(hit).not.toHaveBeenCalled();
  });

  it('a class-level @RateLimit applies to every handler of the controller', async () => {
    const { run, hit } = setup(() => true);
    await run(
      ClassLevel.prototype.list,
      { user: { userId: 'u1' } },
      ClassLevel,
    );
    expect(hit.mock.calls[0][0]).toBe('feed:user:u1');
  });

  it('counts per IP and per hashed email; the email itself never reaches Redis', async () => {
    const { run, hit } = setup(() => true);
    await run(Dummy.prototype.login, {
      ip: '1.2.3.4',
      body: { email: ' Alice@Example.com ' },
    });
    const keys = hit.mock.calls.map((c) => c[0]);
    expect(keys[0]).toBe('login:ip:1.2.3.4');
    expect(keys[1]).toMatch(/^login:email:[0-9a-f]{32}$/);
    expect(keys.join()).not.toMatch(/alice/i);
  });

  it('the same email in another case/spacing maps to the same counter', async () => {
    const { run, hit } = setup(() => true);
    await run(Dummy.prototype.login, { ip: 'a', body: { email: 'bob@x.io' } });
    await run(Dummy.prototype.login, {
      ip: 'b',
      body: { email: '  BOB@x.io ' },
    });
    expect(hit.mock.calls[1][0]).toBe(hit.mock.calls[3][0]);
  });

  it('over the limit: 429 with Retry-After', async () => {
    const { run, headers } = setup((key) => !key.includes(':email:'));
    const err = await run(Dummy.prototype.login, {
      ip: '1.1.1.1',
      body: { email: 'a@b.co' },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(429);
    expect(headers['Retry-After']).toBe('7');
  });

  it('a non-string email is skipped instead of crashing', async () => {
    const { run, hit } = setup(() => true);
    await run(Dummy.prototype.login, {
      ip: '1.1.1.1',
      body: { email: { $ne: 1 } },
    });
    expect(hit).toHaveBeenCalledTimes(1);
  });
});

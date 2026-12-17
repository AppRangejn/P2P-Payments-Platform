import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CsrfGuard } from '../../src/auth/csrf.guard';

const guard = new CsrfGuard(
  new ConfigService({
    CORS_ORIGINS: 'http://localhost:3000, https://app.example',
  }),
);
const run = (method: string, headers: Record<string, string>) =>
  guard.canActivate({
    switchToHttp: () => ({ getRequest: () => ({ method, headers }) }),
  } as never);

describe('CsrfGuard', () => {
  it.each(['GET', 'HEAD', 'OPTIONS'])('%s needs nothing', (m) => {
    expect(run(m, {})).toBe(true);
    expect(run(m, { origin: 'https://evil.example' })).toBe(true);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    '%s without the custom header is 403',
    (m) => {
      expect(() => run(m, {})).toThrow(ForbiddenException);
      expect(() => run(m, { origin: 'http://localhost:3000' })).toThrow(
        ForbiddenException,
      );
      expect(() => run(m, { 'x-requested-with': 'XMLHttpRequest' })).toThrow(
        ForbiddenException,
      );
    },
  );

  it('a foreign Origin is 403 even with the header', () => {
    expect(() =>
      run('POST', {
        origin: 'https://evil.example',
        'x-requested-with': 'bff',
      }),
    ).toThrow(ForbiddenException);
    expect(() =>
      run('POST', {
        origin: 'http://localhost:3000.evil.example',
        'x-requested-with': 'bff',
      }),
    ).toThrow(ForbiddenException);
  });

  it('an allowed Origin (or none) with the header passes', () => {
    expect(
      run('POST', {
        origin: 'http://localhost:3000',
        'x-requested-with': 'bff',
      }),
    ).toBe(true);
    expect(
      run('POST', { origin: 'https://app.example', 'x-requested-with': 'bff' }),
    ).toBe(true);
    expect(run('POST', { 'x-requested-with': 'bff' })).toBe(true);
  });
});

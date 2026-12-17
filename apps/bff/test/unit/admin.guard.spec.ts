import { ForbiddenException } from '@nestjs/common';
import { AdminGuard } from '../../src/auth/session.guard';

const run = (user: unknown) =>
  new AdminGuard().canActivate({
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as never);

describe('AdminGuard', () => {
  it('lets an admin through', () => {
    expect(run({ role: 'admin' })).toBe(true);
  });
  it.each([
    [{ role: 'user' }],
    [{ role: 'ADMIN' }],
    [{ role: '' }],
    [{}],
    [undefined],
  ])('%j is 403', (user) => {
    expect(() => run(user)).toThrow(ForbiddenException);
  });
});

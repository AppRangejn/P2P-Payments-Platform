import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ActivityController } from '../../src/activity/activity.controller';
import { AuthenticatedRequest } from '../../src/auth/jwt-auth.guard';
import { USER_A } from '../support/tokens';

const req = {
  user: { userId: USER_A, role: 'user', exp: 9999999999 },
} as AuthenticatedRequest;
const row = (id: string) => ({
  id,
  type: 'transfer.completed' as const,
  transferId: USER_A,
  payload: {},
  occurredAt: '2026-12-17T10:00:00.000Z',
});

describe('ActivityController', () => {
  const list = jest.fn();
  const controller = new ActivityController(
    { list } as never,
    new ConfigService({ FEED_MAX_PAGE: 3 }),
  );
  beforeEach(() => list.mockReset().mockResolvedValue([]));

  it('always scopes the query to the authenticated user', async () => {
    await controller.list(req);
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_A, limit: 3 }),
    );
  });

  it('returns nextBefore only when a full page came back', async () => {
    list.mockResolvedValueOnce([row('9'), row('8'), row('7')]);
    await expect(controller.list(req)).resolves.toMatchObject({
      nextBefore: '7',
    });
    list.mockResolvedValueOnce([row('2')]);
    await expect(controller.list(req)).resolves.not.toHaveProperty(
      'nextBefore',
    );
  });

  it('catch-up (after) reports hasMore', async () => {
    list.mockResolvedValueOnce([row('6'), row('7'), row('8')]);
    await expect(
      controller.list(req, undefined, undefined, '5'),
    ).resolves.toMatchObject({ hasMore: true });
  });

  it('caps the page size at FEED_MAX_PAGE', async () => {
    await controller.list(req, undefined, undefined, undefined, '1000');
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ limit: 3 }));
  });

  it.each([
    ['an unknown type', ['nope']],
    ['a non-numeric before', [undefined, '1 OR 1=1']],
    ['a non-numeric after', [undefined, undefined, 'x']],
    ['before and after together', [undefined, '5', '3']],
    ['a zero limit', [undefined, undefined, undefined, '0']],
    ['a negative limit', [undefined, undefined, undefined, '-1']],
    ['a huge cursor', [undefined, '9'.repeat(30)]],
  ])('rejects %s with 400 and never queries', async (_n, args) => {
    await expect(
      controller.list(req, ...(args as [string?, string?, string?, string?])),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(list).not.toHaveBeenCalled();
  });
});

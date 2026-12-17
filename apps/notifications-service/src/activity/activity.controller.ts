import {
  BadRequestException,
  Controller,
  Get,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ACTIVITY_TYPES, ActivityItemView } from '../events/live-message';
import { ActivityRepository, isActivityType } from './activity.repository';

const CURSOR_RE = /^\d{1,18}$/;

export interface FeedPage {
  items: ActivityItemView[];
  /** Pass as `before` for the next (older) page; absent on the last page. */
  nextBefore?: string;
  /** For `after` queries: true when more rows newer than the last one exist. */
  hasMore?: boolean;
}

/**
 * The user's activity feed. The owner is ALWAYS the authenticated user (from
 * the token); there is no user id parameter to tamper with, so another
 * user's feed cannot be requested (IDOR by construction).
 */
@ApiTags('activity')
@ApiBearerAuth('user-token')
@ApiResponse({ status: 401, description: 'Missing or invalid access token' })
@Controller('activity')
@UseGuards(JwtAuthGuard)
export class ActivityController {
  private readonly maxPage: number;

  constructor(
    private readonly repo: ActivityRepository,
    config: ConfigService,
  ) {
    this.maxPage = Number(config.get('FEED_MAX_PAGE') ?? 100);
  }

  /**
   * `GET /activity?type=&before=&after=&limit=`
   * - default / `before`: newest first, page back in time.
   * - `after`: catch-up after a reconnect, oldest first.
   */
  @Get()
  @ApiOperation({ summary: 'My activity feed (newest first, or catch-up with `after`)' })
  @ApiQuery({ name: 'type', required: false, enum: ACTIVITY_TYPES })
  @ApiQuery({ name: 'before', required: false, description: 'Numeric cursor: older than this id' })
  @ApiQuery({ name: 'after', required: false, description: 'Numeric cursor: newer than this id, oldest first. Not together with `before`' })
  @ApiQuery({ name: 'limit', required: false, description: 'Positive integer, capped by the server' })
  @ApiOkResponse({
    description: 'A page of feed items (transferId or billId is set per item)',
    schema: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'object' } },
        nextBefore: { type: 'string', description: 'Cursor for the next older page' },
        hasMore: { type: 'boolean', description: 'For `after` queries only' },
      },
      required: ['items'],
    },
  })
  @ApiResponse({ status: 400, description: 'Invalid type, cursor or limit' })
  async list(
    @Request() req: AuthenticatedRequest,
    @Query('type') type?: string,
    @Query('before') before?: string,
    @Query('after') after?: string,
    @Query('limit') limit?: string,
  ): Promise<FeedPage> {
    if (type !== undefined && !isActivityType(type)) {
      throw new BadRequestException(
        `type must be one of: ${ACTIVITY_TYPES.join(', ')}`,
      );
    }
    for (const [name, value] of [
      ['before', before],
      ['after', after],
    ] as const) {
      if (value !== undefined && !CURSOR_RE.test(value)) {
        throw new BadRequestException(`${name} must be a numeric cursor`);
      }
    }
    if (before !== undefined && after !== undefined) {
      throw new BadRequestException('use either before or after, not both');
    }
    let size = this.maxPage;
    if (limit !== undefined) {
      if (!/^\d{1,4}$/.test(limit) || Number(limit) < 1) {
        throw new BadRequestException('limit must be a positive integer');
      }
      size = Math.min(Number(limit), this.maxPage);
    }
    const items = await this.repo.list({
      userId: req.user.userId,
      type,
      before,
      after,
      limit: size,
    });
    if (after !== undefined) return { items, hasMore: items.length === size };
    return {
      items,
      ...(items.length === size
        ? { nextBefore: items[items.length - 1].id }
        : {}),
    };
  }
}

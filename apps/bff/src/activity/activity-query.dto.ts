import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, Matches } from 'class-validator';

export const ACTIVITY_TYPES = [
  'transfer.created',
  'transfer.completed',
  'transfer.failed',
  'transfer.received',
  'split.requested',
  'split.paid',
  'split.settled',
  'split.overdue',
] as const;

const CURSOR = /^\d{1,18}$/;

export class ActivityQueryDto {
  @ApiPropertyOptional({ enum: ACTIVITY_TYPES })
  @IsOptional()
  @IsIn(ACTIVITY_TYPES)
  type?: string;

  @ApiPropertyOptional({ description: 'Older than this row id (newest first)' })
  @IsOptional()
  @Matches(CURSOR)
  before?: string;

  @ApiPropertyOptional({
    description: 'Newer than this row id (catch-up, oldest first)',
  })
  @IsOptional()
  @Matches(CURSOR)
  after?: string;

  @ApiPropertyOptional({ description: '1-100' })
  @IsOptional()
  @Matches(/^([1-9]\d?|100)$/, { message: 'limit must be 1-100' })
  limit?: string;
}

/** Rebuilds the query string from VALIDATED fields only (nothing is echoed raw). */
export function activityQueryString(q: ActivityQueryDto): string {
  const params = new URLSearchParams();
  for (const key of ['type', 'before', 'after', 'limit'] as const) {
    const v = q[key];
    if (v !== undefined) params.set(key, v);
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

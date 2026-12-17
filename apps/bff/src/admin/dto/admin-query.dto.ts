import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsISO8601, IsOptional, Max, Min } from 'class-validator';

/** Mirrors ledger's event-log query (the ledger validates again). */
export class EventLogQueryDto {
  @ApiPropertyOptional({
    description: 'Events with a stream version greater than this',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  after?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

export class ReconciliationQueryDto {
  @ApiPropertyOptional({ description: 'ISO 8601, inclusive' })
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @ApiPropertyOptional({ description: 'ISO 8601, exclusive' })
  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;
}

/** Services whose traces the dashboard may list (nothing user-supplied reaches Jaeger). */
export const TRACE_SERVICES = [
  'bff',
  'ledger-service',
  'payments-service',
  'notifications-service',
] as const;
export const LOOKBACKS = ['1h', '6h', '24h'] as const;

export class TracesQueryDto {
  @ApiPropertyOptional({ enum: TRACE_SERVICES, default: 'bff' })
  @IsOptional()
  @IsIn(TRACE_SERVICES)
  service?: (typeof TRACE_SERVICES)[number];

  @ApiPropertyOptional({ enum: LOOKBACKS, default: '1h' })
  @IsOptional()
  @IsIn(LOOKBACKS)
  lookback?: (typeof LOOKBACKS)[number];

  @ApiPropertyOptional({ minimum: 1, maximum: 20, default: 10 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;
}

export class SagaTimingsQueryDto {
  @ApiPropertyOptional({ enum: LOOKBACKS, default: '1h' })
  @IsOptional()
  @IsIn(LOOKBACKS)
  lookback?: (typeof LOOKBACKS)[number];

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

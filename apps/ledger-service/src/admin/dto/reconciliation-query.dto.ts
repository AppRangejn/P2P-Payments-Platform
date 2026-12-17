import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsOptional } from 'class-validator';

export class ReconciliationQueryDto {
  /** Start of the zero-sum period (inclusive), ISO 8601. */
  @ApiPropertyOptional({ description: 'Inclusive, ISO 8601' })
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  /** End of the zero-sum period (exclusive), ISO 8601. */
  @ApiPropertyOptional({ description: 'Exclusive, ISO 8601' })
  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;
}

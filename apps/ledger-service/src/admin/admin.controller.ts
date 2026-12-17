import {
  BadRequestException,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ReconciliationService } from '../ledger/reconciliation.service';
import { AdminGuard } from './admin.guard';
import { EventLogService } from './event-log.service';
import { EventLogQueryDto } from './dto/event-log-query.dto';
import { ReconciliationQueryDto } from './dto/reconciliation-query.dto';

/** Admin/observability endpoints (spec §4.2 Admin). Admin role only. */
@ApiTags('admin')
@ApiBearerAuth('user-token')
@ApiResponse({ status: 401, description: 'Missing or invalid access token' })
@ApiResponse({ status: 403, description: 'Admin role required' })
@Controller('admin/v1')
@UseGuards(JwtAuthGuard, AdminGuard)
export class AdminController {
  constructor(
    private readonly reconciliation: ReconciliationService,
    private readonly eventLog: EventLogService,
  ) {}

  /**
   * Event log of one wallet in chronological order, paged by `after` (stream
   * version). An admin may read any wallet; everyone else is stopped by the
   * guard. Unknown wallet: 404.
   */
  @Get('wallets/:id/events')
  @ApiOperation({ summary: 'Event log of one wallet (admin)' })
  @ApiResponse({ status: 404, description: 'Unknown wallet' })
  events(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: EventLogQueryDto,
  ) {
    return this.eventLog.read(id, query.after, query.limit);
  }

  /**
   * Global zero-sum for the period plus a full rebuild of every balance from
   * the event log. Always 200 with `consistent: false` when the books
   * disagree: the report is the answer, not an error.
   */
  @Get('reconciliation')
  @ApiOperation({ summary: 'Zero-sum report and balance rebuild (admin)' })
  @ApiResponse({ status: 400, description: '"from" is not before "to"' })
  reconcile(@Query() query: ReconciliationQueryDto) {
    const from = query.from ? new Date(query.from) : undefined;
    const to = query.to ? new Date(query.to) : undefined;
    if (from && to && from.getTime() >= to.getTime()) {
      throw new BadRequestException('"from" must be before "to"');
    }
    return this.reconciliation.run({ from, to });
  }
}

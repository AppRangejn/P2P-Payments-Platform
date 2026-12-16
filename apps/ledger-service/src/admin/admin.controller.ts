import {
  BadRequestException,
  Controller,
  Get,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ReconciliationService } from '../ledger/reconciliation.service';
import { AdminGuard } from './admin.guard';
import { ReconciliationQueryDto } from './dto/reconciliation-query.dto';

/** Admin/observability endpoints (spec §4.2 Admin). Admin role only. */
@Controller('admin/v1')
@UseGuards(JwtAuthGuard, AdminGuard)
export class AdminController {
  constructor(private readonly reconciliation: ReconciliationService) {}

  /**
   * Global zero-sum for the period plus a full rebuild of every balance from
   * the event log. Always 200 with `consistent: false` when the books
   * disagree: the report is the answer, not an error.
   */
  @Get('reconciliation')
  reconcile(@Query() query: ReconciliationQueryDto) {
    const from = query.from ? new Date(query.from) : undefined;
    const to = query.to ? new Date(query.to) : undefined;
    if (from && to && from.getTime() >= to.getTime()) {
      throw new BadRequestException('"from" must be before "to"');
    }
    return this.reconciliation.run({ from, to });
  }
}

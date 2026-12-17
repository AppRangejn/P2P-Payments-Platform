import {
  Controller,
  Get,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/**
 * Readiness for operators and orchestrators: the process is up AND its own
 * database answers. Compose deliberately keeps its TCP probe (README, issue 6). A bounded `SELECT 1` (the probe must never hang)
 * turns a dead database into a 503 instead of a "healthy" container. The
 * driver error is logged by the caller's logger, never returned.
 */
@ApiExcludeController()
@Controller('health')
export class HealthController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @Optional() private readonly timeoutMs = 2000,
  ) {}

  @Get()
  async check() {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.dataSource.query('SELECT 1'),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('health check timed out')),
            this.timeoutMs,
          );
        }),
      ]);
      return { status: 'ok', service: 'payments-service' };
    } catch {
      throw new ServiceUnavailableException({ status: 'unavailable' });
    } finally {
      clearTimeout(timer);
    }
  }
}

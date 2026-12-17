import { Controller, Get } from '@nestjs/common';

/** Liveness for the compose healthcheck (no dependencies checked on purpose). */
@Controller('health')
export class HealthController {
  @Get()
  check() {
    return { status: 'ok', service: 'notifications-service' };
  }
}

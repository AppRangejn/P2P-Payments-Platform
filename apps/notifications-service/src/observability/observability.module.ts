import { Global, Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { loggerParams } from './logging';
import { MetricsController } from './metrics';

@Global()
@Module({
  imports: [LoggerModule.forRoot(loggerParams('notifications-service'))],
  controllers: [MetricsController],
})
export class ObservabilityModule {}

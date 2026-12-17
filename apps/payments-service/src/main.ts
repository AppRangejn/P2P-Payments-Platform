// Tracing MUST be the first import: instrumentations patch http/pg/ioredis
// when those modules are first required (ADR 0008).
import { startTracing, stopTracing } from './observability/tracing';
startTracing('payments-service');

import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { setupSwagger } from './swagger';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  // SIGTERM/SIGINT let workers finish their in-flight step before exiting.
  app.enableShutdownHooks();
  // Flush the last spans after Nest's own shutdown hooks have run.
  process.once('beforeExit', () => void stopTracing());
  // Unknown fields are rejected, not silently dropped (`forbidNonWhitelisted`).
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  // Explicit allow-list instead of the starter's `enableCors()` (any origin).
  const origins = app
    .get(ConfigService)
    .get<string>('CORS_ORIGINS', '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (origins.length > 0) {
    app.enableCors({ origin: origins, credentials: true });
  }
  if (app.get(ConfigService).get('SWAGGER_ENABLED') === 'true') {
    setupSwagger(app);
  }
  const port = app.get(ConfigService).getOrThrow<number>('PORT');
  await app.listen(port);
  app.get(Logger).log(`payments-service listening on ${port}`);
}
bootstrap();

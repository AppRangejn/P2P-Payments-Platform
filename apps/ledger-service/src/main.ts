// Tracing MUST be the first import: instrumentations patch http/pg/ioredis
// when those modules are first required (ADR 0008).
import { startTracing, stopTracing } from './observability/tracing';
startTracing('ledger-service');

import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { setupSwagger } from './swagger';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  // SIGTERM/SIGINT run onApplicationShutdown: the outbox relay finishes its
  // in-flight batch and flushes the Kafka producer before the process exits.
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
  // The Next.js frontend calls the API server-side, so none is needed there.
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
  const port = process.env.PORT ?? 3001;
  await app.listen(port);
  app.get(Logger).log(`ledger-service listening on ${port}`);
}
bootstrap();

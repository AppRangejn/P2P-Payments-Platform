import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  // SIGTERM/SIGINT run onApplicationShutdown: the outbox relay finishes its
  // in-flight batch and flushes the Kafka producer before the process exits.
  app.enableShutdownHooks();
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
  const port = process.env.PORT ?? 3001;
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`ledger-service listening on ${port}`);
}
bootstrap();

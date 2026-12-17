// Tracing MUST be the first import: instrumentations patch http/ioredis
// when those modules are first required (ADR 0008).
import { startTracing, stopTracing } from './observability/tracing';
startTracing('bff');

import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });
  const config = app.get(ConfigService);
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  process.once('beforeExit', () => void stopTracing());

  // Behind N reverse proxies `req.ip` is the real client (rate limits key on it).
  // With 0 the socket address is used and X-Forwarded-For is ignored (spoofing).
  app.set('trust proxy', Number(config.get('TRUST_PROXY_HOPS') ?? 0));
  app.disable('x-powered-by');
  // Bodies here are tiny JSON documents.
  app.useBodyParser('json', { limit: '16kb' });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // Explicit allow-list (also used by the CSRF guard), never `enableCors()`.
  const origins = config
    .getOrThrow<string>('CORS_ORIGINS')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  app.enableCors({
    origin: origins,
    credentials: true,
    methods: ['GET', 'POST'],
    allowedHeaders: [
      'Content-Type',
      'Idempotency-Key',
      'X-Requested-With',
      'X-Correlation-Id',
    ],
    exposedHeaders: [
      'Idempotent-Replayed',
      'Location',
      'Retry-After',
      'X-Correlation-Id',
    ],
    maxAge: 600,
  });

  if (config.get('SWAGGER_ENABLED') === 'true') {
    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle('P2P BFF')
        .setDescription(
          'Browser-facing API (ADR 0002 / 0010). Session = httpOnly cookies; state-changing calls need the X-Requested-With: bff header.',
        )
        .setVersion('1')
        .addCookieAuth('bff_at')
        .build(),
    );
    SwaggerModule.setup('docs', app, doc);
  }

  const port = config.getOrThrow<number>('PORT');
  await app.listen(port);
  app.get(Logger).log(`bff listening on ${port}`);
}
bootstrap();

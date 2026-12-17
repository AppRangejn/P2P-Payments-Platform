import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

export function buildSwaggerDocument(app: INestApplication) {
  return SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('P2P Payments service')
      .setDescription(
        'Transfers (orchestrated saga, ADR 0004) and Split Bill (ADR 0013). Amounts are decimal strings in major units. ' +
          'Every money POST requires an Idempotency-Key header.',
      )
      .setVersion('1')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT (ES256)' },
        'user-token',
      )
      .build(),
  );
}

/**
 * Swagger UI at /docs (JSON at /docs-json). It has no auth of its own, so it
 * is only mounted when SWAGGER_ENABLED=true (default: off in production).
 */
export function setupSwagger(app: INestApplication): void {
  SwaggerModule.setup('docs', app, buildSwaggerDocument(app));
}

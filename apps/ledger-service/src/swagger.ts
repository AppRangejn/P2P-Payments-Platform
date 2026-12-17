import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

/**
 * Swagger UI at /docs (JSON at /docs-json). It has no auth of its own, so it
 * is only mounted when SWAGGER_ENABLED=true (default: off in production).
 */
export function buildSwaggerDocument(app: INestApplication) {
  return SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('P2P Ledger service')
      .setDescription(
        'Accounts, wallets and the event-sourced ledger (ADR 0003). Amounts are decimal strings in major units. ' +
          '`/internal/v1` is for payments-service only (service token) and is not routed by the BFF.',
      )
      .setVersion('1')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT (ES256)' },
        'user-token',
      )
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT (ES256, service)',
        },
        'service-token',
      )
      .build(),
  );
}

export function setupSwagger(app: INestApplication): void {
  SwaggerModule.setup('docs', app, buildSwaggerDocument(app));
}

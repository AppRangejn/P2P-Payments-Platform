import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

export function buildSwaggerDocument(app: INestApplication) {
  return SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('P2P Notifications service')
      .setDescription(
        'Activity feed (REST) built from Kafka events (ADR 0009). Live pushes use a WebSocket at /ws, ' +
          'which OpenAPI cannot describe: connect with a single-use ticket from the BFF (ADR 0011), ' +
          'send {"type":"auth","ticket":...} first, then optionally {"type":"resume","afterId":...}.',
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

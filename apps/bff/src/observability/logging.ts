import { trace } from '@opentelemetry/api';
import type { Params } from 'nestjs-pino';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Structured JSON logs (ADR 0008). Every line gets the active trace/span id,
 * so a log line can be found from a Jaeger trace and vice versa. Credentials
 * are redacted at the logger, not left to each call site.
 */
export function loggerParams(serviceName: string): Params {
  return {
    pinoHttp: {
      level:
        process.env.LOG_LEVEL ??
        (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
      base: { service: serviceName },
      mixin() {
        const ctx = trace.getActiveSpan()?.spanContext();
        return ctx ? { trace_id: ctx.traceId, span_id: ctx.spanId } : {};
      },
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["idempotency-key"]',
          'res.headers["set-cookie"]',
        ],
        censor: '[redacted]',
      },
      // Correlate with the header the services already exchange.
      // Only a well-formed UUID is echoed: an arbitrary client header must
      // not become a log field (size, log forging by downstream parsers).
      customProps: (req) => {
        const id = req.headers['x-correlation-id'];
        return typeof id === 'string' && UUID.test(id)
          ? { correlation_id: id }
          : {};
      },
      // Request bodies are never logged (passwords, amounts).
      serializers: {
        req: (req) => ({
          id: req.id,
          method: req.method,
          url: String(req.url).split('?')[0],
          headers: req.headers,
        }),
      },
      autoLogging: {
        ignore: (req) => req.url === '/metrics' || req.url === '/health',
      },
    },
  };
}

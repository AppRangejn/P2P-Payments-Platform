/**
 * OpenTelemetry bootstrap (ADR 0008). Must be imported BEFORE anything that
 * loads `http`, `pg` or `ioredis`, because the instrumentations patch those
 * modules at require time - hence it is the first import of `main.ts` and is
 * configured from `process.env` directly (Nest's ConfigModule is not up yet).
 *
 * Tracing is opt-in: without OTEL_EXPORTER_OTLP_ENDPOINT (tests, local runs
 * without Jaeger) or with OTEL_SDK_DISABLED=true nothing is started and every
 * `@opentelemetry/api` call is a no-op, so business code never branches on it.
 */
import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';

let sdk: NodeSDK | undefined;

export function tracingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT) && env.OTEL_SDK_DISABLED !== 'true'
  );
}

export function startTracing(serviceName: string): void {
  if (sdk || !tracingEnabled()) return;
  // The SDK reads the service name from this variable (resource detection).
  process.env.OTEL_SERVICE_NAME ??= serviceName;
  sdk = new NodeSDK({
    // Endpoint comes from OTEL_EXPORTER_OTLP_ENDPOINT (+ /v1/traces).
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      new HttpInstrumentation({
        // Health probes and scrapes would drown real traces.
        ignoreIncomingRequestHook: (req) =>
          req.url === '/metrics' || req.url === '/health',
      }),
      // No query text in spans: statements can carry ids and amounts.
      new PgInstrumentation({
        enhancedDatabaseReporting: false,
        // Pool checkouts are noise next to the query spans themselves.
        ignoreConnectSpans: true,
      }),
      new IORedisInstrumentation({ requireParentSpan: true }),
    ],
  });
  sdk.start();
}

/** Flushes pending spans; called on shutdown so the last trace is not lost. */
export async function stopTracing(): Promise<void> {
  const current = sdk;
  sdk = undefined;
  if (current) await current.shutdown().catch(() => undefined);
}

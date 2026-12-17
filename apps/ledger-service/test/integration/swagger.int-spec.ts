import { buildSwaggerDocument } from '../../src/swagger';
import { createTestApp, TestApp } from './helpers';

/**
 * The OpenAPI document is a deliverable (spec §7): it must list the real
 * routes, the auth schemes and the Idempotency-Key header of the money
 * commands, and must not advertise /metrics.
 */
describe('Swagger document (ledger)', () => {
  let t: TestApp;
  let doc: {
    paths: Record<
      string,
      Record<
        string,
        {
          parameters?: { name: string; required?: boolean }[];
          security?: unknown[];
        }
      >
    >;
    components: { securitySchemes: Record<string, unknown> };
  };

  beforeAll(async () => {
    t = await createTestApp();
    doc = JSON.parse(JSON.stringify(buildSwaggerDocument(t.app)));
  });
  afterAll(() => t.app.close());

  it('lists the public, admin and internal routes', () => {
    const routes = Object.entries(doc.paths).flatMap(([p, m]) =>
      Object.keys(m).map((verb) => `${verb.toUpperCase()} ${p}`),
    );
    expect(routes).toEqual(
      expect.arrayContaining([
        'POST /auth/register',
        'POST /auth/login',
        'POST /auth/refresh',
        'POST /wallets',
        'GET /wallets',
        'GET /wallets/{id}',
        'POST /wallets/{id}/deposit',
        'POST /wallets/{id}/withdraw',
        'GET /admin/v1/reconciliation',
        'GET /admin/v1/wallets/{id}/events',
        'POST /internal/v1/accounts/resolve',
        'POST /internal/v1/holds',
        'POST /internal/v1/holds/{holdId}/release',
        'POST /internal/v1/holds/{holdId}/capture',
      ]),
    );
  });

  it('declares both bearer schemes and keeps /metrics out', () => {
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual([
      'service-token',
      'user-token',
    ]);
    expect(
      Object.keys(doc.paths).filter((p) => p.startsWith('/metrics')),
    ).toEqual([]);
  });

  it('marks Idempotency-Key required on every internal money command', () => {
    for (const p of [
      '/internal/v1/holds',
      '/internal/v1/holds/{holdId}/release',
      '/internal/v1/holds/{holdId}/capture',
    ]) {
      const key = doc.paths[p].post.parameters?.find(
        (x) => x.name === 'Idempotency-Key',
      );
      expect(key?.required).toBe(true);
    }
    const deposit = doc.paths['/wallets/{id}/deposit'].post.parameters?.find(
      (x) => x.name === 'Idempotency-Key',
    );
    expect(deposit).toBeDefined();
  });

  it('describes the request bodies (DTOs are annotated)', () => {
    const schemas = (
      doc as unknown as {
        components: {
          schemas: Record<string, { properties?: Record<string, unknown> }>;
        };
      }
    ).components.schemas;
    expect(Object.keys(schemas.DepositDto.properties ?? {})).toEqual([
      'amount',
    ]);
    expect(Object.keys(schemas.PlaceHoldDto.properties ?? {})).toEqual(
      expect.arrayContaining([
        'holdId',
        'accountId',
        'currency',
        'amount',
        'expiresInSeconds',
        'reference',
      ]),
    );
  });
});

import { FakeLedger } from './fake-ledger';
import { createTestApp, TestApp } from './helpers';
import { buildSwaggerDocument } from '../../src/swagger';

/**
 * The OpenAPI document is a deliverable (spec §7): it must list the real
 * routes, the auth scheme and the required Idempotency-Key of every money POST.
 */
describe('Swagger document (payments)', () => {
  const ledger = new FakeLedger();
  let t: TestApp;
  type Param = { name: string; required?: boolean };
  let doc: {
    paths: Record<string, Record<string, { parameters?: Param[] }>>;
    components: {
      securitySchemes: Record<string, unknown>;
      schemas: Record<string, { properties?: Record<string, unknown> }>;
    };
  };

  beforeAll(async () => {
    await ledger.start();
    t = await createTestApp({ saga: { ledgerUrl: ledger.url } });
    doc = JSON.parse(JSON.stringify(buildSwaggerDocument(t.app)));
  });
  afterAll(async () => {
    await t.close();
    await ledger.stop();
  });

  it('lists transfer and split-bill routes and keeps /metrics out', () => {
    const routes = Object.entries(doc.paths).flatMap(([p, m]) =>
      Object.keys(m).map((verb) => `${verb.toUpperCase()} ${p}`),
    );
    expect(routes.sort()).toEqual(
      [
        'GET /split-bills',
        'GET /split-bills/{id}',
        'GET /transfers/{id}',
        'POST /split-bills',
        'POST /split-bills/{id}/shares/{shareId}/pay',
        'POST /transfers',
      ].sort(),
    );
    expect(Object.keys(doc.components.securitySchemes)).toEqual(['user-token']);
  });

  it('marks Idempotency-Key required on every money POST', () => {
    for (const p of [
      '/transfers',
      '/split-bills',
      '/split-bills/{id}/shares/{shareId}/pay',
    ]) {
      const key = doc.paths[p].post.parameters?.find(
        (x) => x.name === 'Idempotency-Key',
      );
      expect(key?.required).toBe(true);
    }
  });

  it('describes the request bodies (DTOs are annotated)', () => {
    const props = (n: string) =>
      Object.keys(doc.components.schemas[n].properties ?? {});
    expect(props('CreateTransferDto')).toEqual(
      expect.arrayContaining([
        'fromWalletId',
        'toWalletIdentifier',
        'amount',
        'currency',
        'toCurrency',
      ]),
    );
    expect(props('CreateSplitBillDto')).toEqual(
      expect.arrayContaining([
        'currency',
        'total',
        'title',
        'dueAt',
        'participants',
      ]),
    );
    expect(props('PaySplitShareDto')).toEqual(['fromWalletId']);
  });
});

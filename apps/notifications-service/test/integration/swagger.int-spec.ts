import { buildSwaggerDocument } from '../../src/swagger';
import { createTestApp, TestApp } from './helpers';

/** The OpenAPI document is a deliverable (spec §7). */
describe('Swagger document (notifications)', () => {
  let t: TestApp;
  let doc: {
    paths: Record<
      string,
      Record<string, { parameters?: { name: string; in: string }[] }>
    >;
    components: { securitySchemes: Record<string, unknown> };
    info: { description: string };
  };

  beforeAll(async () => {
    t = await createTestApp();
    doc = JSON.parse(JSON.stringify(buildSwaggerDocument(t.app)));
  });
  afterAll(() => t.close());

  it('lists only the feed route; /health and /metrics are hidden', () => {
    expect(Object.keys(doc.paths)).toEqual(['/activity']);
    expect(Object.keys(doc.paths['/activity'])).toEqual(['get']);
    expect(Object.keys(doc.components.securitySchemes)).toEqual(['user-token']);
  });

  it('documents the feed query parameters', () => {
    const names = doc.paths['/activity'].get.parameters
      ?.filter((p) => p.in === 'query')
      .map((p) => p.name);
    expect(names?.sort()).toEqual(['after', 'before', 'limit', 'type']);
  });

  it('explains the WebSocket that OpenAPI cannot model', () => {
    expect(doc.info.description).toContain('/ws');
  });
});

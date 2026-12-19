import { afterAll, describe, expect, test } from 'bun:test';
import { createApp } from '../../app';
import { closeRedis } from '../../lib/redis';
import { openApiDocument } from './openapi';

afterAll(closeRedis);

describe('OpenAPI document', () => {
  test('is served and every documented path exists (no 404 from the router)', async () => {
    const app = createApp();
    const res = await app.request('/v1/openapi.json');
    expect(res.status).toBe(200);
    const doc = openApiDocument();
    for (const [path, ops] of Object.entries(doc.paths)) {
      for (const method of Object.keys(ops)) {
        const url = path.replace('{id}', 'x_unknown');
        const r = await app.request(url, {
          method: method.toUpperCase(),
          headers: { 'content-type': 'application/json' },
          body: method === 'get' ? undefined : '{}',
        });
        const body = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
        // a real route answers 2xx, 400 or its own NOT_FOUND for an unknown id; an unmounted one is the router's 404
        expect(r.status === 404 && body.error?.message === 'Not found').toBe(false);
        expect(`${method} ${path} ${r.status}`).not.toContain(' 405');
      }
    }
  });
});

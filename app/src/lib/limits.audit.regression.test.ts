// Audit LIM-04 (fe39822 review): the API bound every interface (Bun's default 0.0.0.0) although the unit file says
// 127.0.0.1, and lib/limits.ts was never imported, so Bun's default 128 MB body limit applied when Caddy was bypassed.
// Both tests failed on 696872a (src/serve.ts did not exist; a 1.5 MB body reached the route).
import { describe, expect, test } from 'bun:test';
import { createApp } from '../app';
import { serveOptions } from '../serve';
import { MAX_BODY_BYTES, MAX_REQUEST_BODY_BYTES } from './limits';

describe('LIM-04: loopback only, bounded bodies', () => {
  test('the API listens on 127.0.0.1 with Bun body limit above the app limit', () => {
    const o = serveOptions(() => new Response('ok'));
    expect(o.hostname).toBe('127.0.0.1');
    expect(o.maxRequestBodySize).toBe(MAX_REQUEST_BODY_BYTES);
    expect(MAX_REQUEST_BODY_BYTES).toBeGreaterThan(MAX_BODY_BYTES);
    const server = Bun.serve({ ...o, port: 0 });
    try {
      expect(server.hostname).toBe('127.0.0.1');
    } finally {
      server.stop(true);
    }
  });

  test('a body over 1 MB gets the JSON 413 before any route reads it', async () => {
    const app = createApp();
    const big = JSON.stringify({ pad: 'x'.repeat(MAX_BODY_BYTES + 1) });
    const r = await app.request('/v1/checkout/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(big.length) },
      body: big,
    });
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('VALIDATION');
    // a normal body still reaches the route (refused there as an invalid request, not as too large)
    const small = await app.request('/v1/checkout/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(small.status).not.toBe(413);
  });
});

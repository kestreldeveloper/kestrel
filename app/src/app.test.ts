import { expect, test } from 'bun:test';
import { createApp } from './app';

test('GET /health answers with the Robinhood Chain id', async () => {
  const res = await createApp().request('/health');
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, chainId: 4663, version: '0.0.0' });
});

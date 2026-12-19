import { afterEach, expect, test } from 'bun:test';
import { corsSettings, createApp } from './app';

const was = corsSettings.origins;
afterEach(() => {
  corsSettings.origins = was;
});

test('only listed origins get CORS headers, on /v1 only, never with credentials', async () => {
  corsSettings.origins = () => ['https://site.example'];
  const app = createApp();
  const pre = (origin: string, path = '/v1/catalog') =>
    app.request(path, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } });
  const ok = await pre('https://site.example');
  expect(ok.headers.get('access-control-allow-origin')).toBe('https://site.example');
  expect(ok.headers.get('access-control-allow-credentials')).toBeNull();
  expect((await pre('https://evil.example')).headers.get('access-control-allow-origin')).toBeNull();
  expect(
    (await pre('https://site.example', '/v1/webhooks/provider')).headers.get('access-control-allow-origin'),
  ).toBeNull();
});

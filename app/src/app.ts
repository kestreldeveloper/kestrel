import { Hono } from 'hono';
import { config } from './config';

/** The HTTP app. Modules mount their routes here as they land (plans/00 todos 2 to 9). */
export function createApp() {
  const app = new Hono();
  app.get('/health', (c) => c.json({ ok: true, chainId: config.CHAIN_ID, version: config.APP_VERSION }));
  return app;
}

import { Hono } from 'hono';
import { config } from './config';
import { type Env, jsonError, notFound, requestId } from './lib/http';
import { apiDocs } from './modules/api/openapi';
import { checkoutRoutes } from './modules/checkout/routes';
import { providerWebhooks } from './modules/provider/webhooks';

/** The HTTP app. Modules mount their routes here as they land (plans/00 todos 2 to 9). */
export function createApp() {
  const app = new Hono<Env>();
  app.use('*', requestId);
  app.onError(jsonError);
  app.notFound(notFound);
  app.get('/health', (c) => c.json({ ok: true, chainId: config.CHAIN_ID, version: config.APP_VERSION }));
  providerWebhooks(app);
  checkoutRoutes(app);
  apiDocs(app);
  return app;
}

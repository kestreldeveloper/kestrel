import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { config } from './config';
import { type Env, jsonError, notFound, requestId } from './lib/http';
import { apiDocs } from './modules/api/openapi';
import { checkoutRoutes } from './modules/checkout/routes';
import { providerWebhooks } from './modules/provider/webhooks';

/** Browser origins the site may call /v1 from (injectable for tests). */
export const corsSettings = { origins: (): readonly string[] => config.WEB_ORIGINS };

/** The HTTP app. Modules mount their routes here as they land (plans/00 todos 2 to 9). */
export function createApp() {
  const app = new Hono<Env>();
  app.use('*', requestId);
  app.onError(jsonError);
  app.notFound(notFound);
  // The site calls /v1 from its own origin; webhooks and health are not for browsers. No credentials are ever sent.
  const siteCors = cors({
    origin: (o) => (corsSettings.origins().includes(o) ? o : null),
    allowMethods: ['GET', 'POST'],
    allowHeaders: ['content-type', 'idempotency-key'],
    maxAge: 600,
  });
  app.use('/v1/*', async (c, next) => {
    if (c.req.path.startsWith('/v1/webhooks/')) await next();
    else return siteCors(c, next);
  });
  app.get('/health', (c) => c.json({ ok: true, chainId: config.CHAIN_ID, version: config.APP_VERSION }));
  providerWebhooks(app);
  checkoutRoutes(app);
  apiDocs(app);
  return app;
}

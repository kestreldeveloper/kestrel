import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { config } from './config';
import { type Env, jsonError, notFound, requestId } from './lib/http';
import { idempotency } from './lib/idempotency';
import { apiDocs } from './modules/api/openapi';
import { authRoutes } from './modules/auth/routes';
import { batchRoutes } from './modules/batches/routes';
import { checkoutRoutes } from './modules/checkout/routes';
import { apiKeyAuthorizer } from './modules/orgs/apikeys';
import { orgRoutes } from './modules/orgs/routes';
import { providerWebhooks } from './modules/provider/webhooks';
import { mountLedgerRoutes } from './modules/settlement/routes';
import { webhookRoutes } from './modules/webhooks/routes';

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
    allowHeaders: ['content-type', 'idempotency-key', 'authorization'],
    maxAge: 600,
  });
  app.use('/v1/*', async (c, next) => {
    if (c.req.path.startsWith('/v1/webhooks/')) await next();
    else return siteCors(c, next);
  });
  app.get('/health', (c) => c.json({ ok: true, chainId: config.CHAIN_ID, version: config.APP_VERSION }));
  // a retried POST replays the first answer instead of running twice
  for (const path of ['/v1/checkout/quote', '/v1/topup/quote', '/v1/checkout/:id/submitted'])
    app.use(path, idempotency());
  providerWebhooks(app);
  checkoutRoutes(app);
  authRoutes(app);
  orgRoutes(app);
  batchRoutes(app);
  webhookRoutes(app);
  mountLedgerRoutes(app, { authorize: apiKeyAuthorizer('ledger:read') });
  apiDocs(app);
  return app;
}

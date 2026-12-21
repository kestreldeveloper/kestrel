import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { config } from './config';
import { environmentSettings } from './lib/environment';
import { AppError } from './lib/errors';
import { type Env, jsonError, notFound, requestId } from './lib/http';
import { idempotency } from './lib/idempotency';
import { MAX_BODY_BYTES } from './lib/limits';
import { clientIpFrom, hashIp, ipBucket, orderRoutesLimit } from './lib/ratelimit';
import { getFastRedis } from './lib/redis';
import { runAsClient } from './lib/upstream';
import { ordersClosed, windDown } from './lib/windDown';
import { apiDocs } from './modules/api/openapi';
import { authRoutes } from './modules/auth/routes';
import { batchRoutes } from './modules/batches/routes';
import { checkoutRoutes } from './modules/checkout/routes';
import { deliveryRoutes } from './modules/delivery/routes';
import { peerOf } from './modules/fraud/geofence';
import { sanctionsAgeHours } from './modules/fraud/sanctions';
import { apiKeyAuthorizer } from './modules/orgs/apikeys';
import { orgRoutes } from './modules/orgs/routes';
import { providerWebhooks } from './modules/provider/webhooks';
import { receiptRoutes } from './modules/receipts/routes';
import { lastAnchoredHour } from './modules/receipts/store';
import { sandboxRoutes } from './modules/sandbox/routes';
import { mountLedgerRoutes } from './modules/settlement/routes';
import { webhookRoutes } from './modules/webhooks/routes';

/** Browser origins the site may call /v1 from (injectable for tests). */
export const corsSettings = { origins: (): readonly string[] => config.WEB_ORIGINS };

/** /health reads the sanctions list age with a short bound, so a Redis outage never stalls the health check. */
export const healthSettings = {
  sanctionsAgeHours: async (): Promise<number | null> => {
    let t: ReturnType<typeof setTimeout> | undefined;
    try {
      const age = await Promise.race([
        sanctionsAgeHours(Date.now(), getFastRedis()),
        new Promise<null>((resolve) => {
          t = setTimeout(() => resolve(null), 300);
        }),
      ]);
      return age === null ? null : Math.round(age * 10) / 10;
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  },
  /** Receipt anchoring (null when off): the last hour the job saw anchored with its own root, read with a short bound. */
  receiptAnchor: async (
    nowMs = Date.now(),
    enabled = config.RECEIPT_ANCHOR_ADDRESS !== '',
  ): Promise<{ lastAnchoredHour: number | null; lagSec: number | null } | null> => {
    if (!enabled) return null;
    let t: ReturnType<typeof setTimeout> | undefined;
    try {
      const last = await Promise.race([
        lastAnchoredHour(),
        new Promise<undefined>((resolve) => {
          t = setTimeout(() => resolve(undefined), 300);
        }),
      ]);
      if (last === undefined) return { lastAnchoredHour: null, lagSec: null };
      // the hour after the last anchored one is due once it ends: lag counts from there
      const lagSec = last === null ? null : Math.max(0, Math.floor(nowMs / 1000) - (last + 2) * 3600);
      return { lastAnchoredHour: last, lagSec };
    } catch {
      return { lastAnchoredHour: null, lagSec: null };
    } finally {
      clearTimeout(t);
    }
  },
};

/** The HTTP app. Modules mount their routes here as they land (plans/00 todos 2 to 9). */
export function createApp() {
  const app = new Hono<Env>();
  app.use('*', requestId);
  app.onError(jsonError);
  app.notFound(notFound);
  app.use('*', windDown()); // r1b-ops-03: the wind-down switch, before every route
  // audit LIM-04: no route reads a body over 1 MB, even with Caddy (2 MB) bypassed
  app.use(
    '*',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: () => {
        throw new AppError('VALIDATION', 'The request body is larger than 1 MB.', 413);
      },
    }),
  );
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
  // ok means this process answers; the rest is read by kestrel-watch and the run sheet (never secrets)
  app.get('/health', async (c) => {
    // present only when anchoring is on: the last hour the worker saw anchored, and how far behind that is
    const receiptAnchor = await healthSettings.receiptAnchor();
    return c.json({
      ok: true,
      environment: environmentSettings.env(),
      chainId: config.CHAIN_ID,
      version: config.APP_VERSION,
      nodeEnv: config.NODE_ENV,
      providerMode: config.PROVIDER_MODE,
      providerLiveWrites: config.PROVIDER_LIVE_WRITES,
      ordersClosed: ordersClosed(),
      sanctionsAgeHours: await healthSettings.sanctionsAgeHours(),
      ...(receiptAnchor ? { receiptAnchor } : {}),
    });
  });
  // audit LIM-03: every /v1 request runs as its client network, so its Provider calls come out of that client's share
  app.use('/v1/*', (c, next) => {
    const ip = clientIpFrom(c, peerOf(c));
    return runAsClient(ip ? hashIp(ipBucket(ip)) : 'unknown', () => next());
  });
  // r1b area A: order-creating POSTs are rate limited per client network (IPv6 /64) before anything else runs
  app.use('/v1/*', orderRoutesLimit());
  // a retried POST replays the first answer instead of running twice
  for (const path of [
    '/v1/checkout/quote',
    '/v1/topup/quote',
    '/v1/checkout/:id/submitted',
    '/v1/checkout/:id/topup',
  ])
    app.use(path, idempotency());
  // the developer sandbox only (a no-op on the live API): simulated orders, and no real quote or payment call
  sandboxRoutes(app);
  providerWebhooks(app);
  checkoutRoutes(app);
  authRoutes(app);
  orgRoutes(app);
  batchRoutes(app);
  deliveryRoutes(app);
  webhookRoutes(app);
  receiptRoutes(app);
  mountLedgerRoutes(app, { authorize: apiKeyAuthorizer('ledger:read') });
  apiDocs(app);
  return app;
}

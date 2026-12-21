import { existsSync } from 'node:fs';
import type { MiddlewareHandler } from 'hono';
import { config } from '../config';

// The wind-down switch (docs/runbooks/shutdown.md step 2, and the incident brake in the launch run sheet). While
// /etc/kestrel/ORDERS_CLOSED exists (the same file Caddy checks) or ORDERS_CLOSED=true, every route that creates an
// order, a quote, a batch or a payment answers 503. Read per request: touching or removing the file needs no restart.
// Everything else stays open, so open orders still settle: order status, the submitted-payment calls, the Provider
// webhook, sign-in, approvals of requests that already exist.

/** Every POST route that starts new money flowing. windDown.test.ts fails when a POST route is in neither list. */
export const ORDER_CREATING_ROUTES = [
  '/v1/checkout/quote',
  '/v1/topup/quote',
  '/v1/orgs/:id/checkout/quote',
  '/v1/orgs/:id/approvals',
  '/v1/orgs/:id/batches',
  '/v1/orgs/:id/batches/:batchId/approval',
  '/v1/orgs/:id/batches/:batchId/pay',
] as const;

export const windDownSettings = {
  flagFile: (): string => config.ORDERS_CLOSED_FILE,
  envClosed: (): boolean => config.ORDERS_CLOSED,
};

export function ordersClosed(): boolean {
  if (windDownSettings.envClosed()) return true;
  const f = windDownSettings.flagFile();
  return f !== '' && existsSync(f);
}

const pattern = (route: string) => new RegExp(`^${route.replace(/:[A-Za-z]+/g, '[^/]+')}/?$`);
const CLOSED = ORDER_CREATING_ROUTES.map(pattern);

export const isOrderCreating = (method: string, path: string): boolean =>
  method === 'POST' && CLOSED.some((re) => re.test(path));

export const CLOSED_BODY = {
  error: { code: 'CLOSED', message: 'Kestrel is closed to new orders. Open orders still complete.' },
} as const;

/** Mounted first in createApp, before any route. */
export const windDown = (): MiddlewareHandler => async (c, next) => {
  if (isOrderCreating(c.req.method, c.req.path) && ordersClosed()) {
    c.header('cache-control', 'no-store');
    return c.json(CLOSED_BODY, 503);
  }
  await next();
};

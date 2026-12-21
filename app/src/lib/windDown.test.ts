// r1b-ops-03 regression. The wind-down switch (/etc/kestrel/ORDERS_CLOSED, read per request) is enforced in the app,
// not only by the Caddy matcher, and covers every route that creates an order, a quote, a batch or a payment. The
// route list is read from the mounted app: a new POST route that is in neither list below fails this test, so it
// cannot be added without deciding whether the switch must close it.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../app';
import { isOrderCreating, ORDER_CREATING_ROUTES, windDownSettings } from './windDown';

/** POST routes that stay open while closed: open orders settle, members sign in, orgs are managed. */
const STAYS_OPEN = [
  // recipients open cards that were already paid for
  '/v1/card-link/code',
  '/v1/card-link/open',
  '/v1/card-link/details',
  '/v1/webhooks/provider',
  '/v1/checkout/:id/submitted',
  // the second payment of a two-step card completes an order already paid for (its card is issued)
  '/v1/checkout/:id/topup',
  '/v1/orgs/:id/batches/:batchId/submitted',
  '/v1/auth/passkey/register-options',
  '/v1/auth/passkey/add',
  '/v1/auth/step-up/options',
  '/v1/auth/sessions/revoke-all',
  '/v1/auth/passkey/login-options',
  '/v1/auth/passkey/login',
  '/v1/auth/wallet/nonce',
  '/v1/auth/wallet/login',
  '/v1/auth/logout',
  '/v1/orgs',
  '/v1/invites/accept',
  '/v1/orgs/:id/members',
  '/v1/orgs/:id/members/:memberId/role',
  '/v1/orgs/:id/members/:memberId/remove',
  '/v1/orgs/:id/members/:memberId/credentials/:credentialId/remove',
  '/v1/orgs/:id/policy',
  '/v1/orgs/:id/approvals/:requestId/options',
  '/v1/orgs/:id/approvals/:requestId/approve',
  '/v1/orgs/:id/api-keys',
  '/v1/orgs/:id/api-keys/:keyId/revoke',
  '/v1/orgs/:id/webhooks',
  '/v1/orgs/:id/webhooks/:hookId/disable',
  '/v1/orgs/:id/webhooks/:hookId/rotate',
];

const real = { ...windDownSettings };
afterEach(() => Object.assign(windDownSettings, real));

const app = createApp();
const postRoutes = () =>
  [...new Set(app.routes.filter((r) => r.method === 'POST').map((r) => r.path))].filter(
    (p) => !p.endsWith('*'),
  );
const concrete = (route: string) => route.replace(/:([A-Za-z]+)/g, (_m, n) => `${n}_x`);

test('every mounted POST route is listed: closed by the switch, or deliberately left open', () => {
  const routes = postRoutes();
  const unlisted = routes.filter(
    (p) => !(ORDER_CREATING_ROUTES as readonly string[]).includes(p) && !STAYS_OPEN.includes(p),
  );
  console.log(
    `[r1b-ops-03] ${routes.length} POST routes; closed while ORDERS_CLOSED: ${ORDER_CREATING_ROUTES.length}`,
  );
  expect(unlisted).toEqual([]);
  // and nothing listed has gone stale
  for (const p of [...ORDER_CREATING_ROUTES, ...STAYS_OPEN]) expect(routes).toContain(p);
});

test('with the flag file present every order-creating POST answers 503 CLOSED; the rest is untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kestrel-winddown-'));
  const flag = join(dir, 'ORDERS_CLOSED');
  windDownSettings.flagFile = () => flag;
  windDownSettings.envClosed = () => false;
  const hit = async (path: string) =>
    app.request(concrete(path), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' },
      body: '{}',
    });
  try {
    for (const p of ORDER_CREATING_ROUTES) expect(isOrderCreating('POST', concrete(p))).toBe(true);
    for (const p of STAYS_OPEN) expect(isOrderCreating('POST', concrete(p))).toBe(false);
    // open: the switch is off, nothing answers CLOSED
    for (const p of ORDER_CREATING_ROUTES)
      expect((await (await hit(p)).text()).includes('"CLOSED"')).toBe(false);
    writeFileSync(flag, ''); // sudo touch /etc/kestrel/ORDERS_CLOSED: read per request, no restart
    for (const p of ORDER_CREATING_ROUTES) {
      const r = await hit(p);
      expect([p, r.status]).toEqual([p, 503]);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('CLOSED');
    }
    // the submitted-payment routes and the Provider webhook still reach their handlers
    for (const p of [
      '/v1/checkout/:id/submitted',
      '/v1/webhooks/provider',
      '/v1/orgs/:id/batches/:batchId/submitted',
    ])
      expect((await (await hit(p)).text()).includes('"CLOSED"')).toBe(false);
    // GET is never closed
    expect(isOrderCreating('GET', '/v1/checkout/quote')).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ORDERS_CLOSED=true in the environment closes the same routes without the file', () => {
  windDownSettings.flagFile = () => '/nonexistent/ORDERS_CLOSED';
  windDownSettings.envClosed = () => true;
  return (async () => {
    const r = await app.request('/v1/topup/quote', { method: 'POST', body: '{}' });
    expect(r.status).toBe(503);
  })();
});

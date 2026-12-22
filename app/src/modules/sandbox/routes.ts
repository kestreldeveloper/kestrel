import { randomBytes } from 'node:crypto';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { isSandbox } from '../../lib/environment';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { idempotency } from '../../lib/idempotency';
import { clientIp, enforceLimit, enforceNetworkLimit, enforceOrgOrderLimit } from '../../lib/ratelimit';
import { CLOSED_BODY, ordersClosed } from '../../lib/windDown';
import { QuoteBody, usdToMicros } from '../checkout/routes';
import { API_SCOPES, type ApiScope, authenticateKey, createApiKey, type KeyContext } from '../orgs/apikeys';
import { createOrg } from '../orgs/repository';
import { createSandboxOrder, moveSandboxOrder, STEPS, sandboxOrder, sandboxView } from './service';

// /v1/sandbox/keys: a first test key. /v1/sandbox/orders: simulated orders. Both mounted only when KESTREL_ENV=sandbox (the live API answers 404). Orders take a
// sandbox API key (kst_test_) and act for its organization.

/**
 * Routes that hand out calls to sign. Relay does not serve testnet, and a top-up quote is for real money on another
 * chain whatever chain this API runs on, so the sandbox refuses them all before their handlers run.
 */
export const REAL_PAYMENT_ROUTES = [
  '/v1/checkout/quote',
  '/v1/checkout/:id/topup',
  '/v1/topup/quote',
  '/v1/orgs/:id/checkout/quote',
  '/v1/orgs/:id/batches/:batchId/pay',
] as const;

const refuseRealPayment: MiddlewareHandler<Env> = async (c, next) => {
  if (c.req.method !== 'POST') return next();
  throw new AppError(
    'CONFLICT',
    'The sandbox cannot build a real payment: Relay does not serve Robinhood Chain testnet. Use POST /v1/sandbox/orders.',
  );
};

const CreateBody = QuoteBody.pick({
  buyer: true,
  productId: true,
  amountUsd: true,
  recipientEmail: true,
}).extend({
  recipientEmail: z.string().max(254).email(),
  memo: z.string().trim().max(200).optional(),
  costCenter: z.string().trim().max(64).optional(),
  approvalRequestId: z.string().max(64).optional(),
});
const KeyBody = z.object({ name: z.string().trim().min(1).max(80) }).strict();

/** New test keys per client network and hour, per IPv6 /48 and hour, and for the whole sandbox and day. */
export const TEST_KEY_LIMITS = { perNetwork: 5, per48: 20, perDay: 500 };

const MoveBody = z.object({ step: z.enum(STEPS) }).strict();

async function keyOf(c: Context<Env>, scope: ApiScope): Promise<KeyContext> {
  c.header('cache-control', 'no-store');
  const key = (c.req.header('authorization') ?? '').match(/^Bearer\s+(kst_\S+)$/)?.[1];
  const k = key ? await authenticateKey(key) : null;
  if (!k)
    throw new AppError('UNAUTHENTICATED', 'Send a sandbox API key (Authorization: Bearer kst_test_...).');
  if (!k.scopes.includes(scope))
    throw new AppError('FORBIDDEN', `This API key needs the ${scope} scope for this.`);
  await enforceLimit(c, 'apikey', k.keyId, k.rateLimit, 60);
  return k;
}

/** Mounts the sandbox routes, or nothing at all on the live API. */
export function sandboxRoutes(app: Hono<Env>): void {
  if (!isSandbox()) return;
  for (const path of REAL_PAYMENT_ROUTES) app.use(path, refuseRealPayment);
  // One call to a working key: a new organization that no wallet or passkey can sign in to, and a key for it. Nothing
  // here is worth protecting (testnet, mock Provider), so there is no sign-up; the limits keep the database small.
  app.post('/v1/sandbox/keys', async (c) => {
    c.header('cache-control', 'no-store');
    const b = KeyBody.safeParse(await c.req.json().catch(() => null));
    if (!b.success) throw new AppError('VALIDATION', 'Send { "name": "your app" }, up to 80 characters.');
    const { perNetwork, per48, perDay } = TEST_KEY_LIMITS;
    await enforceNetworkLimit(c, 'sandbox-key', clientIp(c), perNetwork, per48, 3_600);
    await enforceLimit(c, 'sandbox-key-all', 'all', perDay, 86_400);
    const nobody = `0x${randomBytes(20).toString('hex')}`;
    const { org, ownerId } = await createOrg({
      name: b.data.name,
      owner: { kind: 'wallet', address: nobody },
    });
    const made = await createApiKey({
      orgId: org.id,
      name: 'First test key',
      scopes: [...API_SCOPES],
      createdBy: ownerId,
    });
    return c.json({ orgId: org.id, key: made.key, keyId: made.keyId, scopes: made.scopes }, 201);
  });
  app.use('/v1/sandbox/orders', idempotency());
  app.post('/v1/sandbox/orders', async (c) => {
    const k = await keyOf(c, 'orders:write');
    if (ordersClosed()) return c.json(CLOSED_BODY, 503);
    await enforceOrgOrderLimit(c, k.orgId);
    const b = CreateBody.safeParse(await c.req.json().catch(() => null));
    if (!b.success)
      throw new AppError('VALIDATION', 'Send buyer, productId, amountUsd (as text) and recipientEmail.');
    const { amountUsd, buyer, ...rest } = b.data;
    const order = await createSandboxOrder({
      ...rest,
      buyer: buyer as `0x${string}`,
      amountMicros: usdToMicros(amountUsd),
      orgId: k.orgId,
      memberId: k.memberId,
    });
    return c.json(await sandboxView(order), 201);
  });
  app.get('/v1/sandbox/orders/:id', async (c) => {
    const k = await keyOf(c, 'orders:read');
    return c.json(await sandboxView(await sandboxOrder(k.orgId, c.req.param('id'))));
  });
  app.post('/v1/sandbox/orders/:id/move', async (c) => {
    const k = await keyOf(c, 'orders:write');
    const b = MoveBody.safeParse(await c.req.json().catch(() => null));
    if (!b.success) throw new AppError('VALIDATION', 'Send { "step": "pay" }, "deliver" or "fail".');
    return c.json(await sandboxView(await moveSandboxOrder(k.orgId, c.req.param('id'), b.data.step)));
  });
}

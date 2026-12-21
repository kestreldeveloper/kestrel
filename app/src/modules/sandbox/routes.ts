import type { Context, Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { isSandbox } from '../../lib/environment';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { idempotency } from '../../lib/idempotency';
import { enforceLimit, enforceOrgOrderLimit } from '../../lib/ratelimit';
import { CLOSED_BODY, ordersClosed } from '../../lib/windDown';
import { QuoteBody, usdToMicros } from '../checkout/routes';
import { type ApiScope, authenticateKey, type KeyContext } from '../orgs/apikeys';
import { createSandboxOrder, moveSandboxOrder, STEPS, sandboxOrder, sandboxView } from './service';

// /v1/sandbox/orders: simulated orders, mounted only when KESTREL_ENV=sandbox (the live API answers 404). They take a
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

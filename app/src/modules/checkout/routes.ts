import type { Hono } from 'hono';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { type CheckoutOrder, createCheckout, getCheckout } from './service';

const QuoteBody = z.object({
  buyer: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  productId: z.string().regex(/^[a-z0-9-]{1,64}$/),
  /** USD, up to 2 decimals, as text. */
  amountUsd: z.string().regex(/^\d{1,6}(\.\d{1,2})?$/),
  recipientEmail: z.string().max(254),
  cardholderName: z.string().max(80).optional(),
});

const usdToMicros = (s: string) => {
  const [w = '0', f = ''] = s.split('.');
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, '0'));
};

/** What the buyer sees before signing: every fee, the total, the exact calls. */
function view(o: CheckoutOrder) {
  return {
    orderId: o.orderId,
    status: o.status,
    lockedUntil: new Date(o.lockedUntil).toISOString(),
    fees: {
      cardMicros: o.amountMicros,
      providerFeeMicros: o.providerFeeMicros,
      relayFeeMicros: o.relayFeeMicros,
      kestrelFeeMicros: o.kestrelFeeMicros,
      totalMicros: o.totalMicros,
    },
    relayRequestId: o.relayRequestId,
    batchHash: o.batchHash,
    calls: o.calls,
  };
}

export function checkoutRoutes(app: Hono<Env>): void {
  app.post('/v1/checkout/quote', async (c) => {
    c.header('cache-control', 'no-store');
    const parsed = QuoteBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError('VALIDATION', 'Invalid checkout request.');
    const b = parsed.data;
    const order = await createCheckout({
      buyer: b.buyer as `0x${string}`,
      productId: b.productId,
      amountMicros: usdToMicros(b.amountUsd),
      recipientEmail: b.recipientEmail,
      cardholderName: b.cardholderName,
    });
    return c.json(view(order), 201);
  });
  app.get('/v1/checkout/:id', async (c) => {
    c.header('cache-control', 'no-store');
    const order = await getCheckout(c.req.param('id'));
    if (!order) throw new AppError('NOT_FOUND', 'Order not found.');
    return c.json(view(order));
  });
}

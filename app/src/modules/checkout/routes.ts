import type { Hono } from 'hono';
import { z } from 'zod';
import { config } from '../../config';
import { isSandbox } from '../../lib/environment';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import {
  catalogLimit,
  clientIpFrom,
  enforceLimit,
  hashIp,
  hintSource,
  ipBucket,
  rateLimitSettings,
} from '../../lib/ratelimit';
import { rawJsonBody } from '../auth/http';
import { reserveTopup } from '../fraud';
import { countryOf, peerOf } from '../fraud/geofence';
import { getTopupStatus, onSubmitted } from '../orders';
import { getOrder, type OrderRow } from '../orders/repository';
import { getProvider, type Product } from '../provider';
import { createCardTopup, topupLegsOf } from './card-topup';
import { type CheckoutOrder, createCheckout, getCheckout } from './service';
import { createTopup, getTopup, TOPUP_SOURCES } from './topup';

const TxHash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const SubmittedBody = z
  .object({ txHashes: z.array(TxHash).min(1).max(2), userOpHash: TxHash.optional() })
  .strict();

/** Card product ids: the mock catalog uses dashes, izipay card types use underscores (`visa_online`). */
export const ProductId = z.string().regex(/^[a-z0-9_-]{1,64}$/);

export const QuoteBody = z.object({
  buyer: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  productId: ProductId,
  /** USD, up to 2 decimals, as text. */
  amountUsd: z.string().regex(/^\d{1,6}(\.\d{1,2})?$/),
  recipientEmail: z.string().max(254),
  cardholderName: z.string().max(80).optional(),
  payWith: z.enum(['USDG', 'ETH']).default('USDG'),
  /** The wallet will send the calls as one batch (EIP-5792). An ETH order cannot be paid that way (see below). */
  atomic: z.boolean().optional(),
});

/**
 * r3 side observation: an ETH fee is a plain transfer, so the matcher finds it only as its own top-level transaction
 * (to the fee Safe, empty input, from the buyer). Inside a wallet batch (EIP-7702 or ERC-4337) it is an internal call
 * that no log shows and the public RPC cannot trace, so the order would never land. Refused at quote time.
 */
export const ETH_BATCH_REFUSED =
  'ETH cannot be paid as one batched wallet call: the Kestrel fee must be its own transaction. Pay with USDG, or send the ETH transactions one by one.';

const CardTopupBody = z
  .object({
    buyer: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    payWith: z.enum(['USDG', 'ETH']).default('USDG'),
    atomic: z.boolean().optional(),
    /** USD to put on the card, up to 2 decimals. The first top-up is the card's face value (may be left out). */
    amountUsd: z
      .string()
      .regex(/^\d{1,6}(\.\d{1,2})?$/)
      .optional(),
  })
  .strict();

const TopupBody = z.object({
  buyer: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  originChainId: z.number().int(),
  amountUsd: z.string().regex(/^\d{1,6}(\.\d{1,2})?$/),
});

export const usdToMicros = (s: string) => {
  const [w = '0', f = ''] = s.split('.');
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, '0'));
};

/** Said with every two-step card quote, before the first signature. */
export const TOPUP_NOTE =
  'This card is issued first, with a zero balance. Its amount is loaded by a second payment once the card is issued.';

/** What the buyer sees before signing: every fee, the total, the exact calls. */
export function view(o: CheckoutOrder) {
  return {
    orderId: o.orderId,
    productId: o.productId,
    status: o.status,
    lockedUntil: new Date(o.lockedUntil).toISOString(),
    fees: {
      cardMicros: o.amountMicros,
      providerFeeMicros: o.providerFeeMicros,
      relayFeeMicros: o.relayFeeMicros,
      kestrelFeeMicros: o.kestrelFeeMicros,
      totalMicros: o.totalMicros,
      maxTotalMicros: o.maxTotalMicros,
    },
    pay: { asset: o.payWith, amount: o.total, decimals: o.payWith === 'ETH' ? 18 : 6 },
    ...(o.ethUsdPrice8 ? { ethUsdPrice8: o.ethUsdPrice8 } : {}),
    relayRequestId: o.relayRequestId,
    ...(o.depositId ? { depositId: o.depositId } : {}),
    batchHash: o.batchHash,
    calls: o.calls,
    // wallets without atomic batching: one permit signature, then this one transaction (CHECKOUT_ADDRESS set only)
    ...(o.contract ? { contract: o.contract } : {}),
    // two-step card Provider: which payment this is; the card payment says a second (top-up) payment follows
    leg: o.leg ?? 'card',
    ...(o.parentOrderId ? { parentOrderId: o.parentOrderId } : {}),
    ...(o.topupRequired
      ? {
          topupRequired: true,
          ...(o.topupEstimate ? { topupEstimate: o.topupEstimate } : {}),
          topupNote: TOPUP_NOTE,
        }
      : {}),
  };
}

/**
 * The same order from its Postgres row, when there is no quote copy: it is kept for 3 days, and the orders of a bulk
 * batch never had one. It says what was ordered and never how to pay it: no calls, no contract section, no deposit id
 * or batch hash, and a price lock that is over. Like the live answer it names no email, organization, batch or memo.
 */
export function storedView(row: OrderRow) {
  return {
    orderId: row.id,
    productId: row.productId,
    status: row.status,
    quoteExpired: true,
    lockedUntil: new Date(Math.min(row.lockedUntil.getTime(), Date.now())).toISOString(),
    fees: {
      cardMicros: row.amountMicros.toString(),
      providerFeeMicros: row.providerFeeMicros.toString(),
      relayFeeMicros: row.relayFeeMicros.toString(),
      kestrelFeeMicros: row.kestrelFeeMicros.toString(),
      totalMicros: row.totalMicros.toString(),
      maxTotalMicros: row.maxTotalMicros.toString(),
    },
    pay: { asset: row.payWith, amount: row.total.toString(), decimals: row.payWith === 'ETH' ? 18 : 6 },
    ...(row.ethUsdPrice8 ? { ethUsdPrice8: row.ethUsdPrice8.toString() } : {}),
    relayRequestId: row.relayRequestId,
    calls: [],
    leg: row.leg,
    ...(row.parentOrderId ? { parentOrderId: row.parentOrderId } : {}),
    ...(row.topupRequired ? { topupRequired: true, topupNote: TOPUP_NOTE } : {}),
  };
}

/**
 * Where the order is now (from the order record the worker moves; the quote copy above never changes). A two-step
 * card order also says whether its first top-up is due, whether a top-up can be built now, how many were credited, and
 * the latest top-up payment's state. There is no deadline: an issued card stays open for top-ups.
 */
const OPEN_LEG: ReadonlySet<string> = new Set(['built', 'landed', 'bridged', 'paid', 'review']);

export async function progressOf(orderId: string, known?: OrderRow) {
  const row = known ?? (await getOrder(orderId));
  if (!row) return null;
  const base = { status: row.status, leg: row.leg, supportId: row.supportId };
  if (row.leg !== 'card' || !row.topupRequired) return base;
  const legs = await topupLegsOf(row.id);
  const latest = legs[0];
  const open = legs.some((l) => OPEN_LEG.has(l.status));
  const loaded = row.status === 'issued' || row.status === 'fulfilled';
  return {
    ...base,
    topup: {
      due: row.status === 'issued' && !open,
      available: loaded && !open,
      credited: legs.filter((l) => l.status === 'fulfilled').length,
      latest: latest ? { orderId: latest.id, status: latest.status } : null,
    },
  };
}

/**
 * Review r2 (skeptic, r2-money-02) and r3-money-05: GET /v1/catalog is public and unauthenticated, so it is served from
 * a per-process cache at most CATALOG_CACHE_SEC old, and limited per client network. Concurrent misses share one
 * Provider call. A failed call is remembered for CATALOG_FAIL_CACHE_SEC (the last good catalog is served meanwhile when
 * there is one), so a Provider fault never turns every request into a call.
 */
export const catalogCache = {
  ttlMs: () => config.CATALOG_CACHE_SEC * 1000,
  failTtlMs: () => config.CATALOG_FAIL_CACHE_SEC * 1000,
  now: () => Date.now(),
  entry: null as null | { at: number; failed: boolean; products: Promise<Product[]> },
  lastGood: null as Product[] | null,
  clear() {
    this.entry = null;
    this.lastGood = null;
  },
};

function cachedCatalog(): Promise<Product[]> {
  const now = catalogCache.now();
  const e = catalogCache.entry;
  if (e && now - e.at < (e.failed ? catalogCache.failTtlMs() : catalogCache.ttlMs())) return e.products;
  const entry = { at: now, failed: false, products: Promise.resolve([] as Product[]) };
  entry.products = getProvider()
    .catalog()
    .then(
      (p) => {
        catalogCache.lastGood = p;
        return p;
      },
      (err) => {
        entry.failed = true;
        entry.at = catalogCache.now();
        if (catalogCache.lastGood) return catalogCache.lastGood;
        throw err;
      },
    );
  entry.products.catch(() => undefined);
  catalogCache.entry = entry;
  return entry.products;
}

// Review r2: the checkout POSTs read JSON only (415 otherwise, as the auth and org routes), so a cross-site form post
// cannot reach them.
/**
 * Mounts the public checkout routes: GET /v1/catalog, POST /v1/checkout/quote, GET /v1/checkout/:id,
 * POST /v1/checkout/:id/submitted (payment hints, kept per client network, MON-L3), and the top-up quote and status.
 */
export function checkoutRoutes(app: Hono<Env>): void {
  app.get('/v1/catalog', async (c) => {
    await catalogLimit(c);
    c.header('cache-control', 'public, max-age=60');
    const products = await cachedCatalog();
    return c.json({
      products: products.map((p) => ({
        id: p.id,
        network: p.network,
        region: p.region,
        minUsdMicros: p.minUsdMicros.toString(),
        maxUsdMicros: p.maxUsdMicros.toString(),
        feeBps: p.feeBps,
        feeFlatMicros: p.feeFlatMicros.toString(),
        loadFeeFlatMicros: p.loadFeeFlatMicros?.toString(),
        applePay: p.applePay,
        expiryMonths: p.expiryMonths,
        rules: p.rules,
      })),
      kestrelFeeBps: config.KESTREL_FEE_BPS,
      payWith: ['USDG', 'ETH'],
      topupSources: Object.entries(TOPUP_SOURCES).map(([chainId, s]) => ({ chainId: Number(chainId), ...s })),
    });
  });
  app.post('/v1/topup/quote', async (c) => {
    c.header('cache-control', 'no-store');
    const parsed = TopupBody.safeParse(await rawJsonBody(c));
    if (!parsed.success) throw new AppError('VALIDATION', 'Invalid top-up request.');
    if (!TOPUP_SOURCES[parsed.data.originChainId])
      throw new AppError('VALIDATION', 'That chain is not supported.');
    const usdgMicros = usdToMicros(parsed.data.amountUsd);
    // r1b-ops-06: every top-up quote is a Relay call, so it is reserved on the buyer's and the network's daily
    // top-up windows first (the per-network request rate limit runs before this, in app.ts)
    const hold = await reserveTopup({
      buyer: parsed.data.buyer,
      ip: clientIpFrom(c, peerOf(c)) || null,
      micros: usdgMicros,
    });
    let t: Awaited<ReturnType<typeof createTopup>>;
    try {
      t = await createTopup({
        buyer: parsed.data.buyer as `0x${string}`,
        originChainId: parsed.data.originChainId,
        usdgMicros,
      });
    } catch (err) {
      // refused before the Relay call (amount out of range, screened wallet): the reservation is given back;
      // a Relay failure keeps it until it expires
      if (err instanceof AppError && (err.code === 'VALIDATION' || err.code === 'FORBIDDEN'))
        await hold.release();
      throw err;
    }
    await hold.commit([t.topupId]);
    return c.json(t, 201);
  });
  app.get('/v1/topup/:id', async (c) => {
    c.header('cache-control', 'no-store');
    const t = await getTopup(c.req.param('id'));
    if (!t) throw new AppError('NOT_FOUND', 'Top-up not found.');
    return c.json({ ...t, route: await getTopupStatus(t.topupId) });
  });
  app.post('/v1/checkout/:id/submitted', async (c) => {
    c.header('cache-control', 'no-store');
    const parsed = SubmittedBody.safeParse(await rawJsonBody(c));
    if (!parsed.success) throw new AppError('VALIDATION', 'Send the transaction hash (or both, for ETH).');
    // MON-L3: hints are kept per source (the poster's network, hashed as for rate limits); the network that asked
    // for the quote has reserved hint slots and its own budget
    return c.json(
      await onSubmitted(c.req.param('id'), parsed.data.txHashes, {
        userOpHash: parsed.data.userOpHash,
        source: hintSource(clientIpFrom(c, peerOf(c))),
      }),
      202,
    );
  });
  app.post('/v1/checkout/quote', async (c) => {
    c.header('cache-control', 'no-store');
    const parsed = QuoteBody.safeParse(await rawJsonBody(c));
    if (!parsed.success) throw new AppError('VALIDATION', 'Invalid checkout request.');
    const b = parsed.data;
    if (b.payWith === 'ETH' && b.atomic === true) throw new AppError('VALIDATION', ETH_BATCH_REFUSED);
    const order = await createCheckout({
      buyer: b.buyer as `0x${string}`,
      productId: b.productId,
      amountMicros: usdToMicros(b.amountUsd),
      recipientEmail: b.recipientEmail,
      cardholderName: b.cardholderName,
      payWith: b.payWith,
      ip: clientIpFrom(c, peerOf(c)) || null,
      country: countryOf(c),
    });
    return c.json(view(order), 201);
  });
  app.get('/v1/checkout/:id', async (c) => {
    c.header('cache-control', 'no-store');
    const id = c.req.param('id');
    const order = await getCheckout(id);
    if (!order) {
      // a simulated order is read with its organization's test key only (modules/sandbox)
      const row = isSandbox() ? null : await getOrder(id);
      if (!row) throw new AppError('NOT_FOUND', 'Order not found.');
      return c.json({ ...storedView(row), progress: await progressOf(id, row) });
    }
    const progress = await progressOf(order.orderId);
    return c.json({ ...view(order), ...(progress ? { progress } : {}) });
  });
  // A top-up of a two-step card: only the card order's payer, only once the card is issued (card-topup.ts). Not closed
  // by the wind-down middleware (the first top-up completes an open order; card-topup.ts refuses a repeat top-up while
  // orders are closed), but limited per client network like a quote.
  app.post('/v1/checkout/:id/topup', async (c) => {
    c.header('cache-control', 'no-store');
    const ip = clientIpFrom(c, peerOf(c));
    await enforceLimit(c, 'order-ip', hashIp(ipBucket(ip)), rateLimitSettings.orderRoutesPerIpMin(), 60);
    const parsed = CardTopupBody.safeParse(await rawJsonBody(c));
    if (!parsed.success) throw new AppError('VALIDATION', 'Invalid top-up request.');
    if (parsed.data.payWith === 'ETH' && parsed.data.atomic === true)
      throw new AppError('VALIDATION', ETH_BATCH_REFUSED);
    const order = await createCardTopup({
      parentOrderId: c.req.param('id'),
      buyer: parsed.data.buyer as `0x${string}`,
      payWith: parsed.data.payWith,
      ...(parsed.data.amountUsd !== undefined ? { amountMicros: usdToMicros(parsed.data.amountUsd) } : {}),
      ip: ip || null,
    });
    return c.json(view(order), 201);
  });
}

import { and, eq, gte, inArray, lt, notInArray, sql } from 'drizzle-orm';
import { config } from '../../config';
import { getDb } from '../../db/client';
import { cards, type OrderStatus, orders, refunds } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { hintSource } from '../../lib/ratelimit';
import { getRedis } from '../../lib/redis';
import { ordersClosed } from '../../lib/windDown';
import { assessTopup } from '../fraud';
import { getOrder, type OrderRow } from '../orders/repository';
import { ProviderError } from '../provider';
import {
  buildError,
  buildInvoicePayment,
  type CheckoutOrder,
  checkoutSettings,
  getCheckout,
  kestrelFee,
  storeBuiltOrder,
} from './service';

// Top-ups of a two-step card (izipay, D7): the Provider issues the card at 0 and its payer puts money on it with
// separate payments, each its own order row (leg 'topup') the worker settles like any payment. Same route and checks as
// the card payment (Relay EXACT_OUTPUT to the Provider's top-up invoice, the guard, decode before sign, the
// KestrelCheckout section), with the Kestrel fee in the same operation.
//
// Rules:
// - only the card order's payer, and only once the card is issued. No deadline and no attempt cap: the card stays open
//   for top-ups for as long as it exists;
// - the first top-up puts the face value the card was quoted for on it and moves the card order issued -> fulfilled;
//   after that the payer may top it up again, any number of times, with an amount of their choice inside the product's
//   range (whole cents);
// - repeat top-ups are capped per UTC day (USD on the card): per payer wallet (CARD_TOPUP_PAYER_DAY_MICROS), per org
//   for an org's cards (CARD_TOPUP_ORG_DAY_MICROS) and across everyone (CARD_TOPUP_GLOBAL_DAY_MICROS). Every top-up opened
//   that day counts, the first ones too, except those that expired or were refunded. The first top-up is never refused
//   by these caps: its amount was reserved on the velocity windows when the card was quoted;
// - one open top-up per card (a unique index), one top-up being prepared per payer at a time (a Redis lock around the
//   cap check and the Provider call);
// - the Provider's top-up invoice is opened with idem key = the top-up order id, recorded on the card order first;
// - the Kestrel fee is KESTREL_FEE_BPS of the top-up amount less the card's fee credit: fees this card already paid and
//   kept (the card payment's fee, which a bulk row pays there, and the fee of a top-up whose payment came back without
//   it) less the fee due on its top-ups that were delivered.

const OPEN: OrderStatus[] = ['built', 'landed', 'bridged', 'paid', 'review'];
const lockKey = (payer: string) => `checkout:card-topup:lock:${payer.toLowerCase()}`;

export type CardTopupRequest = {
  parentOrderId: string;
  buyer: `0x${string}`;
  payWith?: 'USDG' | 'ETH';
  /** USD micros to put on the card. The first top-up is the card's face value (default); a repeat top-up names it. */
  amountMicros?: bigint;
  ip?: string | null;
};

/** The top-up payments of a card order, newest first. */
export async function topupLegsOf(parentOrderId: string): Promise<OrderRow[]> {
  return getDb()
    .select()
    .from(orders)
    .where(and(eq(orders.parentOrderId, parentOrderId), eq(orders.leg, 'topup')))
    .orderBy(sql`${orders.createdAt} desc`);
}

/**
 * The card's Kestrel fee credit: fees paid for this card and kept, less the fee due on its delivered top-ups. Paid and
 * kept: the card order's own fee, the fee of every fulfilled top-up, and the fee of every refunded top-up whose refund
 * did not include it (a Relay refund returns the deposit only; an owner refund of the deposit only). Never below 0.
 */
export async function feeCredit(parent: OrderRow, legs: OrderRow[]): Promise<bigint> {
  let paid = parent.kestrelFeeMicros;
  let used = 0n;
  for (const l of legs)
    if (l.status === 'fulfilled') {
      paid += l.kestrelFeeMicros;
      used += kestrelFee(l.amountMicros, config.KESTREL_FEE_BPS);
    }
  const refunded = legs.filter((l) => l.status === 'refunded' && l.kestrelFeeMicros > 0n);
  if (refunded.length) {
    const rows = await getDb()
      .select()
      .from(refunds)
      .where(
        inArray(
          refunds.orderId,
          refunded.map((l) => l.id),
        ),
      );
    for (const l of refunded) {
      const r = rows.find((x) => x.orderId === l.id);
      // the refund is in its own asset (owners refund an ETH payment in USDG): compare it in the same unit
      if (r && r.amount < (r.asset === 'ETH' ? l.total : l.totalMicros)) paid += l.kestrelFeeMicros;
    }
  }
  return paid > used ? paid - used : 0n;
}

/** What the top-up payment's Kestrel fee is: KESTREL_FEE_BPS of the amount less the credit, never below 0. */
export const topupFeeDue = (amountMicros: bigint, credit: bigint): bigint => {
  const whole = kestrelFee(amountMicros, config.KESTREL_FEE_BPS);
  return whole > credit ? whole - credit : 0n;
};

const CENT = 10_000n;
const DAY_MS = 86_400_000;

/** USD micros as the buyer reads them: "12.5", "250". */
export const usdText = (micros: bigint): string => {
  const whole = micros / 1_000_000n;
  const frac = (micros % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
};

/** Injectable for tests: the daily top-up caps (config). */
export const cardTopupCaps = {
  payerDayMicros: (): bigint => config.CARD_TOPUP_PAYER_DAY_MICROS,
  orgDayMicros: (): bigint => config.CARD_TOPUP_ORG_DAY_MICROS,
  globalDayMicros: (): bigint => config.CARD_TOPUP_GLOBAL_DAY_MICROS,
};

/**
 * USD micros of top-ups opened in the UTC day of `now` (expired and refunded ones excluded): all of them, or one payer's,
 * or those of one org's cards.
 */
export async function topupsToday(
  now: number,
  who: { payer?: string; orgId?: string } = {},
): Promise<bigint> {
  const from = new Date(Math.floor(now / DAY_MS) * DAY_MS);
  const to = new Date(from.getTime() + DAY_MS);
  const [r] = await getDb()
    .select({ n: sql<string>`coalesce(sum(${orders.amountMicros}), 0)` })
    .from(orders)
    .where(
      and(
        eq(orders.leg, 'topup'),
        gte(orders.createdAt, from),
        lt(orders.createdAt, to),
        notInArray(orders.status, ['expired', 'refunded']),
        who.payer ? sql`lower(${orders.payerAddress}) = ${who.payer.toLowerCase()}` : undefined,
        who.orgId
          ? sql`${orders.parentOrderId} in (select o.id from orders o where o.org_id = ${who.orgId})`
          : undefined,
      ),
    );
  return BigInt(r?.n ?? '0');
}

/**
 * The daily caps on a repeat top-up of `amountMicros`. Refusals say how much is left: the payer's or the org's own
 * room as a 400, everyone's as a 503 (try again tomorrow).
 */
async function checkDailyCaps(
  parent: OrderRow,
  buyer: string,
  amountMicros: bigint,
  now: number,
): Promise<void> {
  const left = (cap: bigint, used: bigint) => (cap > used ? cap - used : 0n);
  const payerLeft = left(cardTopupCaps.payerDayMicros(), await topupsToday(now, { payer: buyer }));
  if (amountMicros > payerLeft)
    throw new AppError('VALIDATION', `You can top up ${usdText(payerLeft)} USD more today.`, 400, {
      leftMicros: payerLeft.toString(),
    });
  if (parent.orgId) {
    const orgLeft = left(cardTopupCaps.orgDayMicros(), await topupsToday(now, { orgId: parent.orgId }));
    if (amountMicros > orgLeft)
      throw new AppError(
        'VALIDATION',
        `Your organization can top up ${usdText(orgLeft)} USD more today.`,
        400,
        { leftMicros: orgLeft.toString() },
      );
  }
  const globalLeft = left(cardTopupCaps.globalDayMicros(), await topupsToday(now));
  if (amountMicros > globalLeft)
    throw new AppError(
      'NO_CAPACITY',
      `Card top-ups are near today's limit: ${usdText(globalLeft)} USD left for everyone. Try again tomorrow.`,
    );
}

/** A repeat top-up's amount: whole cents inside the card product's range. */
async function checkAmount(productId: string, amountMicros: bigint): Promise<void> {
  if (amountMicros <= 0n || amountMicros % CENT !== 0n)
    throw new AppError('VALIDATION', 'Enter an amount in whole cents.');
  let products: Awaited<ReturnType<ReturnType<typeof checkoutSettings.provider>['catalog']>>;
  try {
    products = await checkoutSettings.provider().catalog();
  } catch {
    throw new AppError('UPSTREAM_UNAVAILABLE', 'The card provider is unavailable.');
  }
  const p = products.find((x) => x.id === productId);
  if (!p) throw new AppError('UPSTREAM_UNAVAILABLE', 'The card provider is unavailable.');
  if (amountMicros < p.minUsdMicros)
    throw new AppError('VALIDATION', `The smallest top-up is ${usdText(p.minUsdMicros)} USD.`);
  if (amountMicros > p.maxUsdMicros)
    throw new AppError('VALIDATION', `The most per top-up is ${usdText(p.maxUsdMicros)} USD.`);
}

export async function createCardTopup(req: CardTopupRequest): Promise<CheckoutOrder> {
  const payWith = req.payWith ?? 'USDG';
  const feeSafe = checkoutSettings.feeSafe();
  if (!feeSafe) throw new AppError('NO_CAPACITY', 'Checkout is not open yet.');
  const parent = await getOrder(req.parentOrderId);
  // another wallet's order looks exactly like no order
  if (!parent || parent.payerAddress.toLowerCase() !== req.buyer.toLowerCase())
    throw new AppError('NOT_FOUND', 'Order not found.');
  if (parent.leg !== 'card' || !parent.topupRequired)
    throw new AppError('VALIDATION', 'This card has no top-up payment.');
  // issued: the first top-up (the face value); fulfilled: the card has been loaded and may be topped up again
  if (parent.status !== 'issued' && parent.status !== 'fulfilled')
    throw new AppError('CONFLICT', 'The card is not issued yet.');
  const face = parent.amountMicros;
  const now = checkoutSettings.now();
  await assessTopup(req.buyer);

  const redis = getRedis();
  const token = crypto.randomUUID();
  if ((await redis.set(lockKey(parent.payerAddress), token, 'PX', 60_000, 'NX')) !== 'OK')
    throw new AppError(
      'CONFLICT',
      'A top-up payment is being prepared for this wallet. Try again in a minute.',
    );
  try {
    const legs = await topupLegsOf(parent.id);
    // the first top-up (none credited yet) is the face value; a later one names its amount
    const first = !legs.some((l) => l.status === 'fulfilled');
    const amount = first ? face : (req.amountMicros ?? null);
    if (first && req.amountMicros !== undefined && req.amountMicros !== face)
      throw new AppError(
        'VALIDATION',
        `The first top-up puts the amount the card was quoted for on it: ${usdText(face)} USD.`,
      );
    if (amount === null) throw new AppError('VALIDATION', 'Enter the amount to put on the card.');
    if (!first) {
      // new money, not the completion of an open order: closed with the rest while Kestrel winds down
      if (ordersClosed())
        throw new AppError('NO_CAPACITY', 'Kestrel is closed to new orders. Open orders still complete.');
      await checkAmount(parent.productId, amount);
    }
    const open = legs.find((l) => OPEN.includes(l.status));
    if (open) {
      // the open payment is offered again while it can still be signed, never a second one
      const stored = open.status === 'built' ? await getCheckout(open.id) : null;
      if (
        stored &&
        stored.lockedUntil > now + 60_000 &&
        stored.payWith === payWith &&
        stored.amountMicros === amount.toString()
      )
        return stored;
      throw new AppError(
        'CONFLICT',
        'A top-up payment for this card is already open. Wait until it settles or expires.',
      );
    }
    // the first top-up was reserved on the velocity windows with the card; every later one is held to the day caps
    if (!first) await checkDailyCaps(parent, req.buyer, amount, now);
    const [card] = await getDb().select().from(cards).where(eq(cards.orderId, parent.id));
    if (!card) throw new AppError('CONFLICT', 'The card is not issued yet.');
    const provider = checkoutSettings.provider();
    if (provider.faceValue !== 'topup' || !provider.topupInvoice)
      throw new AppError('UPSTREAM_UNAVAILABLE', 'The card provider is unavailable.');

    const orderId = `ord_${crypto.randomUUID().replaceAll('-', '')}`;
    // the top-up is counted on the card order before the Provider is asked (its idem key is this order id)
    const counted = await getDb()
      .update(orders)
      .set({ topupAttempts: sql`${orders.topupAttempts} + 1`, updatedAt: new Date() })
      .where(and(eq(orders.id, parent.id), inArray(orders.status, ['issued', 'fulfilled'])))
      .returning({ attempts: orders.topupAttempts });
    if (!counted.length) throw new AppError('CONFLICT', 'The card is not issued yet.');

    try {
      const invoice = await provider.topupInvoice(card.providerCardId, amount, orderId);
      if (invoice.onCardMicros < amount)
        throw new ProviderError('rejected', 'validation', 'TOPUP_WORSE_THAN_QUOTE');
      const feeMicros = topupFeeDue(amount, await feeCredit(parent, legs));
      const pay = await buildInvoicePayment({
        orderId,
        buyer: req.buyer,
        payWith,
        feeSafe,
        invoice,
        owedMicros: invoice.chargeMicros,
        feeMicros,
        now,
      });
      const order: CheckoutOrder = {
        orderId,
        status: 'built',
        buyer: req.buyer,
        productId: parent.productId,
        amountMicros: amount.toString(),
        recipientEmailHash: parent.recipientEmailHash,
        invoiceId: invoice.invoiceId,
        invoiceExpiresAt: invoice.expiresAt.getTime(),
        ...pay.fields,
        providerFeeMicros: (invoice.chargeMicros - amount).toString(),
        leg: 'topup',
        parentOrderId: parent.id,
        ...(req.ip ? { clientSource: hintSource(req.ip) } : {}),
        createdAt: now,
      };
      await storeBuiltOrder(order);
      return order;
    } catch (error) {
      // the Provider has the money for the card and is still issuing it (izipay: 30 to 90 seconds)
      if (error instanceof ProviderError && error.code === 'CARD_NOT_READY')
        throw new AppError(
          'CONFLICT',
          'The card is still being issued. Try again in a minute. Nothing was charged.',
        );
      throw buildError(error);
    }
  } finally {
    await redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      lockKey(parent.payerAddress),
      token,
    );
  }
}

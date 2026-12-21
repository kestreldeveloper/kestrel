import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { config } from '../../config';
import { getDb } from '../../db/client';
import { cards, type OrderStatus, orders, refunds } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { hintSource } from '../../lib/ratelimit';
import { getRedis } from '../../lib/redis';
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

// The second payment of a two-step card (izipay, D7): once the Provider has issued the card at 0, its buyer pays the
// face value onto it. Same route and checks as the first payment (Relay EXACT_OUTPUT to the Provider's top-up
// invoice, the guard, decode before sign, the KestrelCheckout section); its own order row (leg 'topup') the worker
// settles exactly like the first payment, then the card order moves issued -> fulfilled.
//
// Rules:
// - only the card order's payer, only once the card is issued (status `issued`), only inside the top-up window
//   (TOPUP_LEG_WINDOW_SEC after issue) and at most TOPUP_LEG_MAX_ATTEMPTS top-up invoices per card;
// - one open top-up per card (a unique index, plus a Redis lock around the Provider call);
// - the Provider's top-up invoice is opened with idem key = the top-up order id, recorded on the card order first;
// - the Kestrel fee is the card's whole fee (KESTREL_FEE_BPS of the face value) less what this card already paid:
//   the first payment's fee (a bulk row pays it there) and the fee of a top-up whose payment came back without it.

const OPEN: OrderStatus[] = ['built', 'landed', 'bridged', 'paid', 'review'];
const lockKey = (parentId: string) => `checkout:card-topup:lock:${parentId}`;

export type CardTopupRequest = {
  parentOrderId: string;
  buyer: `0x${string}`;
  payWith?: 'USDG' | 'ETH';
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
 * Kestrel fee already paid for this card and not spent on a top-up that is (or may be) delivered: the card order's
 * own fee, plus the fee of every refunded top-up whose refund did not include it (a Relay refund returns the deposit
 * only; an owner refund of the deposit only).
 */
export async function feeCredit(parent: OrderRow, legs: OrderRow[]): Promise<bigint> {
  let credit = parent.kestrelFeeMicros;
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
      if (r && r.amount < l.total) credit += l.kestrelFeeMicros;
    }
  }
  return credit;
}

/** What the top-up payment's Kestrel fee is: the card's whole fee less the credit, never below 0. */
export const topupFeeDue = (faceMicros: bigint, credit: bigint): bigint => {
  const whole = kestrelFee(faceMicros, config.KESTREL_FEE_BPS);
  return whole > credit ? whole - credit : 0n;
};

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
  if (parent.status !== 'issued') {
    const why =
      parent.status === 'fulfilled'
        ? 'This card is already topped up.'
        : parent.status === 'unfunded'
          ? 'The top-up window for this card has closed.'
          : 'The card is not issued yet.';
    throw new AppError('CONFLICT', why);
  }
  const now = checkoutSettings.now();
  if (!parent.issuedAt || now > parent.issuedAt.getTime() + config.TOPUP_LEG_WINDOW_SEC * 1000)
    throw new AppError('CONFLICT', 'The top-up window for this card has closed.');
  await assessTopup(req.buyer);

  const redis = getRedis();
  const token = crypto.randomUUID();
  if ((await redis.set(lockKey(parent.id), token, 'PX', 60_000, 'NX')) !== 'OK')
    throw new AppError(
      'CONFLICT',
      'A top-up payment is being prepared for this card. Try again in a minute.',
    );
  try {
    const legs = await topupLegsOf(parent.id);
    const open = legs.find((l) => OPEN.includes(l.status));
    if (open) {
      // the open payment is offered again while it can still be signed, never a second one
      const stored = open.status === 'built' ? await getCheckout(open.id) : null;
      if (stored && stored.lockedUntil > now + 60_000 && stored.payWith === payWith) return stored;
      throw new AppError(
        'CONFLICT',
        'A top-up payment for this card is already open. Wait until it settles or expires.',
      );
    }
    const [card] = await getDb().select().from(cards).where(eq(cards.orderId, parent.id));
    if (!card) throw new AppError('CONFLICT', 'The card is not issued yet.');
    const provider = checkoutSettings.provider();
    if (provider.faceValue !== 'topup' || !provider.topupInvoice)
      throw new AppError('UPSTREAM_UNAVAILABLE', 'The card provider is unavailable.');

    const orderId = `ord_${crypto.randomUUID().replaceAll('-', '')}`;
    // the attempt is counted before the Provider is asked (its idem key is this order id)
    const counted = await getDb()
      .update(orders)
      .set({ topupAttempts: sql`${orders.topupAttempts} + 1`, updatedAt: new Date() })
      .where(
        and(
          eq(orders.id, parent.id),
          eq(orders.status, 'issued'),
          lt(orders.topupAttempts, config.TOPUP_LEG_MAX_ATTEMPTS),
        ),
      )
      .returning({ attempts: orders.topupAttempts });
    if (!counted.length)
      throw new AppError('CONFLICT', 'This card has used every top-up attempt. Contact support.');

    try {
      const face = parent.amountMicros;
      const invoice = await provider.topupInvoice(card.providerCardId, face, orderId);
      if (invoice.onCardMicros < face)
        throw new ProviderError('rejected', 'validation', 'TOPUP_WORSE_THAN_QUOTE');
      const feeMicros = topupFeeDue(face, await feeCredit(parent, legs));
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
        amountMicros: face.toString(),
        recipientEmailHash: parent.recipientEmailHash,
        invoiceId: invoice.invoiceId,
        invoiceExpiresAt: invoice.expiresAt.getTime(),
        ...pay.fields,
        providerFeeMicros: (invoice.chargeMicros - face).toString(),
        leg: 'topup',
        parentOrderId: parent.id,
        ...(req.ip ? { clientSource: hintSource(req.ip) } : {}),
        createdAt: now,
      };
      await storeBuiltOrder(order);
      return order;
    } catch (error) {
      throw buildError(error);
    }
  } finally {
    await redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      lockKey(parent.id),
      token,
    );
  }
}

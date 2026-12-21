import { eq } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { cards } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { ProviderError } from '../provider';
import { orderDeps } from './advance';
import { getOrder, type OrderRow, recordOwnerDelivered } from './repository';

// Owner exit "Provider delivered late" (review -> paid | fulfilled). Reads the Provider first and moves the order only
// on its answers: the invoice must be paid; a card the Provider shows delivered (or activated) closes the order as
// fulfilled; a pending card, or no card id yet, puts it back to paid with a fresh issue budget, and the worker issues
// with the same idem key (the order id), which returns the card the Provider already made.

export type DeliveredResult = { order: OrderRow; invoiceState: string; cardStatus: string | null };

export async function markDelivered(
  orderId: string,
  opts: { reason: string; providerCardId?: string },
): Promise<DeliveredResult> {
  if (!opts.reason.trim()) throw new AppError('VALIDATION', 'Give a reason.');
  const order = await getOrder(orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Order not found.');
  if (order.status !== 'review') throw new AppError('CONFLICT', `Order is ${order.status}, not review.`);
  const provider = orderDeps.provider();
  const read = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      const why = e instanceof ProviderError ? `${e.reason}${e.code ? ` ${e.code}` : ''}` : 'unreachable';
      throw new AppError('UPSTREAM_UNAVAILABLE', `Could not read the Provider (${why}). Nothing changed.`);
    }
  };
  const invoiceState = await read(() => provider.invoiceState(order.providerInvoiceId));
  if (invoiceState !== 'paid')
    throw new AppError(
      'CONFLICT',
      `The Provider shows the invoice as ${invoiceState}, not paid. Nothing changed.`,
    );
  const [stored] = await getDb().select().from(cards).where(eq(cards.orderId, orderId));
  if (stored && opts.providerCardId && stored.providerCardId !== opts.providerCardId)
    throw new AppError('CONFLICT', 'That card id is not the card on record for this order. Nothing changed.');
  const cardId = opts.providerCardId ?? stored?.providerCardId ?? null;
  let cardStatus: string | null = null;
  let last4: string | null = null;
  if (cardId) {
    const s = await read(() => provider.status(cardId));
    cardStatus = s.status;
    last4 = s.last4;
    if (s.status === 'cancelled' || s.status === 'failed')
      throw new AppError('CONFLICT', `The Provider shows the card as ${s.status}. Nothing changed.`);
  }
  const to = cardStatus === 'delivered' || cardStatus === 'activated' ? 'fulfilled' : 'paid';
  const row = await recordOwnerDelivered(orderId, {
    to,
    reason: opts.reason,
    invoiceState,
    providerCardId: cardId,
    cardStatus,
    last4,
  });
  return { order: row, invoiceState, cardStatus };
}

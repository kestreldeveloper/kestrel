import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { advanceOrder, orderDeps } from './advance';
import {
  getCardByProviderId,
  getOrderByInvoice,
  markEventProcessed,
  storeProviderEvent,
  updateCardStatus,
} from './repository';

// Consumer for the signed Provider webhooks (modules/provider/webhooks.ts pushes sanitized events to the Redis list
// `provider:events`). Each event is stored once in Postgres (provider_events) and then used as a HINT: the order is
// advanced from the Provider's own answers, and a card's status is read back from the Provider, never from the event.

export const EVENTS_LIST = 'provider:events';
export const PROCESSING_LIST = 'provider:events:processing';
export const DEAD_LIST = 'provider:events:dead';

type Queued = {
  eventId: string;
  type: string;
  cardId: string | null;
  invoiceId: string | null;
  hash: string;
  at: number;
};

function parse(raw: string): Queued | null {
  try {
    const v = JSON.parse(raw) as Partial<Queued>;
    if (typeof v.eventId !== 'string' || typeof v.type !== 'string' || typeof v.hash !== 'string')
      return null;
    return {
      eventId: v.eventId,
      type: v.type,
      cardId: typeof v.cardId === 'string' ? v.cardId : null,
      invoiceId: typeof v.invoiceId === 'string' ? v.invoiceId : null,
      hash: v.hash,
      at: typeof v.at === 'number' ? v.at : Date.now(),
    };
  } catch {
    return null;
  }
}

/** Reads the card's status from the Provider and stores it (last 4 and status only). */
export async function syncCard(providerCardId: string): Promise<void> {
  const s = await orderDeps.provider().status(providerCardId);
  await updateCardStatus(providerCardId, s.status, s.last4);
}

async function handle(raw: string): Promise<void> {
  const event = parse(raw);
  if (!event) {
    await getRedis().rpush(DEAD_LIST, raw);
    return;
  }
  const byInvoice = event.invoiceId ? await getOrderByInvoice(event.invoiceId) : null;
  const card = event.cardId ? await getCardByProviderId(event.cardId) : null;
  const orderId = byInvoice?.id ?? card?.orderId ?? null;
  await storeProviderEvent({ ...event, orderId });
  if (orderId) await advanceOrder(orderId);
  if (card) await syncCard(card.providerCardId);
  await markEventProcessed(event.eventId);
}

/**
 * Drains up to `max` events. Each one moves to a processing list first and leaves it only after it is stored and
 * handled, so a crash replays it (storing is idempotent on the event id). Returns how many were handled.
 */
export async function drainProviderEvents(max = 100): Promise<number> {
  const redis = getRedis();
  // replay what a crashed run left half done
  for (let i = 0; i < max; i++) {
    const stuck = await redis.lmove(PROCESSING_LIST, EVENTS_LIST, 'RIGHT', 'LEFT');
    if (!stuck) break;
  }
  let n = 0;
  for (; n < max; n++) {
    const raw = await redis.lmove(EVENTS_LIST, PROCESSING_LIST, 'LEFT', 'RIGHT');
    if (!raw) break;
    try {
      await handle(raw);
      await redis.lrem(PROCESSING_LIST, 1, raw);
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'provider event not handled; will retry');
      await redis.lmove(PROCESSING_LIST, EVENTS_LIST, 'RIGHT', 'RIGHT');
      break;
    }
  }
  return n;
}

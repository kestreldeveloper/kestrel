import { createHash } from 'node:crypto';
import type { JobsOptions } from 'bullmq';
import { and, eq, sql } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { type OrderStatus, orders, webhookEndpoints } from '../../db/schema';
import { logger } from '../../lib/logger';

// Webhook events (spec section 5). Producers call the emit functions below AFTER their change is committed; each one
// checks that the org has an active endpoint for the event and, if so, queues one `webhook:emit` job. The job (jobs.ts)
// re-reads the committed state, builds the payload and stores one delivery per endpoint. No org, no webhooks.

export const WEBHOOK_EVENTS = [
  'card.delivered',
  'card.activated',
  'card.failed',
  'batch.completed',
  'order.paid',
  'order.review',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const JOB_EMIT = 'webhook:emit';
export const JOB_DRAIN = 'webhook:drain';
export const JOB_SWEEP = 'webhook:sweep';

/** What a `webhook:emit` job carries. Ids only; the payload is built from the database when the job runs. */
export type EmitJob =
  | { type: 'order.paid' | 'order.review'; eventId: string; at: number; orderId: string; version: number }
  | {
      type: 'card.delivered' | 'card.activated' | 'card.failed';
      eventId: string;
      at: number;
      orderId: string;
      cardId: string;
    }
  | {
      type: 'batch.completed';
      eventId: string;
      at: number;
      orgId: string;
      batchId: string;
      status: string;
      rows: number;
      ok: number;
      failed: number;
    };

/** The queue the jobs go to: the orders queue (imported lazily: the orders worker imports this module). */
export const webhookDeps = {
  enqueue: async (name: string, data: unknown, opts?: JobsOptions): Promise<void> => {
    const { ordersQueue } = await import('../orders/worker');
    await ordersQueue().add(name, data, opts);
  },
};

/** evt_ + 32 hex, derived from what makes the event unique, so a replayed emit is the same event. */
export function eventIdFor(...parts: (string | number)[]): string {
  return `evt_${createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32)}`;
}

/** True when the org has an active endpoint subscribed to `type`. */
export async function hasSubscriber(orgId: string, type: WebhookEvent): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.orgId, orgId),
        eq(webhookEndpoints.active, true),
        sql`${webhookEndpoints.events} @> ${JSON.stringify([type])}::jsonb`,
      ),
    )
    .limit(1);
  return !!row;
}

async function queueEmit(orgId: string, job: EmitJob): Promise<boolean> {
  if (!(await hasSubscriber(orgId, job.type))) return false;
  await webhookDeps.enqueue(JOB_EMIT, job, { jobId: `whe-${job.eventId}`, attempts: 5 });
  return true;
}

const ORDER_EVENTS: Partial<Record<OrderStatus, 'order.paid' | 'order.review'>> = {
  paid: 'order.paid',
  review: 'order.review',
};

/**
 * Called by orders/repository.ts `transition` after its transaction committed. Never throws: a webhook problem must
 * not fail an order move. Returns true when a job was queued.
 */
export async function emitOrderTransition(row: {
  id: string;
  orgId: string | null;
  status: OrderStatus;
  version: number;
  updatedAt: Date;
}): Promise<boolean> {
  const type = ORDER_EVENTS[row.status];
  if (!type || !row.orgId) return false;
  try {
    return await queueEmit(row.orgId, {
      type,
      eventId: eventIdFor(type, row.id, row.version),
      at: row.updatedAt.getTime(),
      orderId: row.id,
      version: row.version,
    });
  } catch (err) {
    logger.warn({ orderId: row.id, type, err: (err as Error).message }, 'webhook event not queued');
    return false;
  }
}

const CARD_EVENTS: Record<string, 'card.delivered' | 'card.activated' | 'card.failed'> = {
  delivered: 'card.delivered',
  activated: 'card.activated',
  failed: 'card.failed',
};

/**
 * Called by orders/repository.ts `updateCardStatus` when a card's status changed. Never throws. The org comes from
 * the card's order (read outside any open transaction: an order's org never changes).
 */
export async function emitCardStatus(card: {
  id: bigint;
  orderId: string;
  status: string;
}): Promise<boolean> {
  const type = CARD_EVENTS[card.status];
  if (!type) return false;
  try {
    const [o] = await getDb().select({ orgId: orders.orgId }).from(orders).where(eq(orders.id, card.orderId));
    if (!o?.orgId) return false;
    return await queueEmit(o.orgId, {
      type,
      eventId: eventIdFor(type, 'card', card.id.toString()),
      at: Date.now(),
      orderId: card.orderId,
      cardId: card.id.toString(),
    });
  } catch (err) {
    logger.warn({ orderId: card.orderId, type, err: (err as Error).message }, 'webhook event not queued');
    return false;
  }
}

/**
 * For the bulk lane: call once a batch reaches its final state (after the commit). Nothing calls it yet. Never throws.
 */
export async function emitBatchCompleted(batch: {
  orgId: string;
  batchId: string;
  status: string;
  rows: number;
  ok: number;
  failed: number;
  at?: Date;
}): Promise<boolean> {
  try {
    return await queueEmit(batch.orgId, {
      type: 'batch.completed',
      eventId: eventIdFor('batch.completed', batch.batchId),
      at: (batch.at ?? new Date()).getTime(),
      orgId: batch.orgId,
      batchId: batch.batchId,
      status: batch.status,
      rows: batch.rows,
      ok: batch.ok,
      failed: batch.failed,
    });
  } catch (err) {
    logger.warn({ batchId: batch.batchId, err: (err as Error).message }, 'webhook event not queued');
    return false;
  }
}

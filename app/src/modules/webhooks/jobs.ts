import { randomUUID } from 'node:crypto';
import type { Job, Queue } from 'bullmq';
import { and, asc, eq, lte, min, sql } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { auditLog, cards, orders, webhookDeliveries, webhookEndpoints } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { decryptSecret, signatureHeader } from './crypto';
import { type EmitJob, JOB_DRAIN, JOB_EMIT, JOB_SWEEP, webhookDeps } from './events';
import { disableEndpoint } from './repository';
import { BlockedDestination, checkUrlShape, resolvePublic } from './ssrf';
import { httpsTransport, type Transport } from './transport';

// Webhook jobs on the orders queue:
//   webhook:emit   one event: re-read the committed state, build the payload, store one delivery per endpoint
//   webhook:drain  one endpoint: send its due deliveries one at a time, oldest event first (a Redis lock keeps it to
//                  one sender per endpoint), then schedule itself for the next retry
//   webhook:sweep  every minute: a drain for every endpoint with a due delivery (catches a lost drain job)
// A delivery is tried at most MAX_ATTEMPTS times over about 24 hours (RETRY_DELAYS_SEC), then marked failed. After
// DISABLE_AFTER failed attempts in a row the endpoint is disabled and a warning alert goes out.

export const MAX_ATTEMPTS = 8;
/** Wait after failed attempt n (1..7): about 23.6 hours from the first attempt to the eighth. */
export const RETRY_DELAYS_SEC = [60, 300, 1800, 7200, 18_000, 28_800, 28_800] as const;
export const DISABLE_AFTER = 20;
const LOCK_MS = 60_000;
const MAX_PER_RUN = 25;
export const SWEEP_EVERY_MS = 60_000;

export const deliveryDeps = {
  transport: httpsTransport as Transport,
  now: (): number => Date.now(),
};

const lockKey = (endpointId: string) => `webhooks:lock:${endpointId}`;

/** Queues a drain of one endpoint at `at` (ms); drains due within the same second share one job. */
export async function scheduleDrain(endpointId: string, at = deliveryDeps.now()): Promise<void> {
  const now = deliveryDeps.now();
  await webhookDeps.enqueue(
    JOB_DRAIN,
    { endpointId },
    { jobId: `whd-${endpointId}-${Math.ceil(at / 1000)}`, delay: Math.max(0, at - now), attempts: 3 },
  );
}

class NotCommitted extends Error {}

const STATUS_OF: Record<EmitJob['type'], string> = {
  'order.paid': 'paid',
  'order.review': 'review',
  'card.delivered': 'delivered',
  'card.activated': 'activated',
  'card.failed': 'failed',
  'batch.completed': 'completed',
};
/** Card statuses that prove a card event happened (a delivered card may already be activated). */
const CARD_SEEN: Record<string, string[]> = {
  delivered: ['delivered', 'activated'],
  activated: ['activated'],
  failed: ['failed'],
};

/** The event's `data`, from committed rows only. Throws NotCommitted while the producer's change is not visible. */
async function eventData(job: EmitJob): Promise<{ orgId: string; data: Record<string, unknown> }> {
  const db = getDb();
  if (job.type === 'batch.completed') {
    return {
      orgId: job.orgId,
      data: { batchId: job.batchId, status: job.status, rows: job.rows, ok: job.ok, failed: job.failed },
    };
  }
  const [order] = await db.select().from(orders).where(eq(orders.id, job.orderId));
  if (!order?.orgId) throw new NotCommitted('order not visible');
  if (job.type === 'order.paid' || job.type === 'order.review') {
    const to = STATUS_OF[job.type] as 'paid' | 'review';
    const [seen] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.orderId, order.id), eq(auditLog.toStatus, to)))
      .limit(1);
    if (!seen || order.version < job.version) throw new NotCommitted('transition not visible');
    return {
      orgId: order.orgId,
      data: {
        orderId: order.id,
        status: to,
        ...(to === 'review' && order.supportId ? { supportId: order.supportId } : {}),
      },
    };
  }
  const cardId = (job as Extract<EmitJob, { cardId: string }>).cardId;
  const [card] = await db
    .select()
    .from(cards)
    .where(eq(cards.id, BigInt(cardId)));
  const status = STATUS_OF[job.type];
  if (!card || card.orderId !== order.id || !CARD_SEEN[status]?.includes(card.status))
    throw new NotCommitted('card status not visible');
  return {
    orgId: order.orgId,
    data: {
      orderId: order.id,
      status,
      cardId,
      ...(card.last4 ? { last4: card.last4 } : {}),
      ...(order.supportId ? { supportId: order.supportId } : {}),
    },
  };
}

/** Builds the event and stores a delivery for every active endpoint of the org that wants it. Returns how many. */
export async function processEmit(job: EmitJob): Promise<number> {
  const { orgId, data } = await eventData(job);
  const body = JSON.stringify({ id: job.eventId, type: job.type, created: Math.floor(job.at / 1000), data });
  const db = getDb();
  const endpoints = await db
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.orgId, orgId),
        eq(webhookEndpoints.active, true),
        sql`${webhookEndpoints.events} @> ${JSON.stringify([job.type])}::jsonb`,
      ),
    );
  if (!endpoints.length) return 0;
  const inserted = await db
    .insert(webhookDeliveries)
    .values(
      endpoints.map((e) => ({
        endpointId: e.id,
        orgId,
        eventId: job.eventId,
        eventType: job.type,
        body,
        eventAt: new Date(job.at),
        nextAttemptAt: new Date(deliveryDeps.now()),
      })),
    )
    .onConflictDoNothing()
    .returning({ endpointId: webhookDeliveries.endpointId });
  for (const e of inserted) await scheduleDrain(e.endpointId);
  return inserted.length;
}

type DeliveryRow = typeof webhookDeliveries.$inferSelect;
type EndpointRow = typeof webhookEndpoints.$inferSelect;

/** One attempt of one delivery. Returns true on a 2xx. */
async function attempt(ep: EndpointRow, d: DeliveryRow): Promise<boolean> {
  const now = deliveryDeps.now();
  let code: number | null = null;
  let error: string | null = null;
  try {
    const secret = decryptSecret(ep.secretEnc, ep.id);
    const address = await resolvePublic(checkUrlShape(ep.url));
    const res = await deliveryDeps.transport({
      url: ep.url,
      address,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Kestrel-Webhooks/1',
        'kestrel-event-id': d.eventId,
        'kestrel-event-type': d.eventType,
        'kestrel-signature': signatureHeader(secret, Math.floor(now / 1000), d.body),
      },
      body: d.body,
    });
    code = res.status;
    if (code < 200 || code >= 300) error = `http_${code}`;
  } catch (e) {
    error =
      e instanceof BlockedDestination
        ? e.why
        : (e as Error).message === 'timeout'
          ? 'timeout'
          : 'network_error';
  }
  const db = getDb();
  const at = new Date(now);
  const attempts = d.attempts + 1;
  if (!error) {
    await db
      .update(webhookDeliveries)
      .set({
        status: 'delivered',
        attempts,
        lastCode: code,
        lastError: null,
        lastAttemptAt: at,
        deliveredAt: at,
      })
      .where(eq(webhookDeliveries.id, d.id));
    await db.update(webhookEndpoints).set({ consecutiveFailures: 0 }).where(eq(webhookEndpoints.id, ep.id));
    return true;
  }
  const last = attempts >= MAX_ATTEMPTS;
  const delay = RETRY_DELAYS_SEC[Math.min(attempts, RETRY_DELAYS_SEC.length) - 1] ?? 0;
  await db
    .update(webhookDeliveries)
    .set({
      status: last ? 'failed' : 'pending',
      attempts,
      lastCode: code,
      lastError: error,
      lastAttemptAt: at,
      nextAttemptAt: new Date(now + delay * 1000),
    })
    .where(eq(webhookDeliveries.id, d.id));
  const [e] = await db
    .update(webhookEndpoints)
    .set({ consecutiveFailures: sql`${webhookEndpoints.consecutiveFailures} + 1` })
    .where(eq(webhookEndpoints.id, ep.id))
    .returning({ n: webhookEndpoints.consecutiveFailures });
  logger.warn({ webhookId: ep.id, eventId: d.eventId, attempts, error }, 'webhook delivery attempt failed');
  if ((e?.n ?? 0) >= DISABLE_AFTER && ep.active) {
    await disableEndpoint(ep.orgId, ep.id, 'failing', at);
    let host = '';
    try {
      host = new URL(ep.url).hostname;
    } catch {}
    await sendAlert(
      `webhook-disabled:${ep.id}`,
      'warning',
      `Webhook ${ep.id} was disabled after ${DISABLE_AFTER} failed deliveries in a row.`,
      { webhookId: ep.id, orgId: ep.orgId, host, lastError: error },
    );
  }
  return false;
}

/**
 * Sends the endpoint's due deliveries one at a time, oldest event first. A failed delivery waits for its retry time
 * while later events go on; the next run is scheduled at the earliest retry. Returns the attempts made, or null when
 * another run holds the endpoint (a later drain is queued).
 */
export async function drainEndpoint(endpointId: string): Promise<number | null> {
  const redis = getRedis();
  const token = randomUUID();
  if ((await redis.set(lockKey(endpointId), token, 'PX', LOCK_MS, 'NX')) !== 'OK') {
    await scheduleDrain(endpointId, deliveryDeps.now() + 3000);
    return null;
  }
  const db = getDb();
  let made = 0;
  try {
    for (; made < MAX_PER_RUN; made++) {
      const [ep] = await db.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, endpointId));
      if (!ep?.active) return made;
      const [d] = await db
        .select()
        .from(webhookDeliveries)
        .where(
          and(
            eq(webhookDeliveries.endpointId, endpointId),
            eq(webhookDeliveries.status, 'pending'),
            lte(webhookDeliveries.nextAttemptAt, new Date(deliveryDeps.now())),
          ),
        )
        .orderBy(asc(webhookDeliveries.eventAt), asc(webhookDeliveries.id))
        .limit(1);
      if (!d) break;
      await redis.pexpire(lockKey(endpointId), LOCK_MS);
      await attempt(ep, d);
    }
    const [next] = await db
      .select({ at: min(webhookDeliveries.nextAttemptAt) })
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.endpointId, endpointId), eq(webhookDeliveries.status, 'pending')));
    if (next?.at) await scheduleDrain(endpointId, Math.max(next.at.getTime(), deliveryDeps.now()));
    return made;
  } finally {
    await redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      lockKey(endpointId),
      token,
    );
  }
}

/** A drain for every endpoint with a due delivery. Returns how many were queued. */
export async function sweepWebhooks(): Promise<number> {
  const rows = await getDb()
    .selectDistinct({ id: webhookDeliveries.endpointId })
    .from(webhookDeliveries)
    .innerJoin(webhookEndpoints, eq(webhookEndpoints.id, webhookDeliveries.endpointId))
    .where(
      and(
        eq(webhookDeliveries.status, 'pending'),
        lte(webhookDeliveries.nextAttemptAt, new Date(deliveryDeps.now())),
        eq(webhookEndpoints.active, true),
      ),
    );
  for (const r of rows) await scheduleDrain(r.id);
  return rows.length;
}

export const isWebhookJob = (name: string): boolean => [JOB_EMIT, JOB_DRAIN, JOB_SWEEP].includes(name);

export async function runWebhookJob(job: Job): Promise<unknown> {
  switch (job.name) {
    case JOB_EMIT:
      try {
        return await processEmit(job.data as EmitJob);
      } catch (e) {
        if (e instanceof NotCommitted) logger.info({ eventId: (job.data as EmitJob).eventId }, e.message);
        throw e;
      }
    case JOB_DRAIN:
      return drainEndpoint(String((job.data as { endpointId?: unknown }).endpointId ?? ''));
    case JOB_SWEEP:
      return sweepWebhooks();
    default:
      throw new Error(`unknown webhook job ${job.name}`);
  }
}

export async function scheduleWebhookJobs(q: Queue): Promise<void> {
  await q.upsertJobScheduler('webhooks-sweep', { every: SWEEP_EVERY_MS }, { name: JOB_SWEEP });
}

import { type Job, Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { logger } from '../../lib/logger';
import { createRedis } from '../../lib/redis';
import { isSettlementJob, runSettlementJob, scheduleSettlementJobs } from '../settlement/jobs';
import { isWebhookJob, runWebhookJob, scheduleWebhookJobs } from '../webhooks/jobs';
import { advanceOrder, orderSettings } from './advance';
import { drainProviderEvents } from './events';
import { listByStatus } from './repository';
import { pollTopups } from './topups';

// BullMQ wiring for the order lane. Keys live under the `kestrel` prefix (BullMQ forbids ':' in queue names), so the
// queue's keys are `kestrel:orders:*`.

export const ORDERS_PREFIX = 'kestrel';
export const ORDERS_QUEUE = 'orders';
export const JOBS = {
  advance: 'advance',
  sweep: 'sweep',
  providerEvents: 'provider-events',
  topups: 'topups',
} as const;

/** Statuses the sweep keeps moving (review is left for the owner). */
export const ACTIVE = ['built', 'landed', 'bridged', 'paid'] as const;

let queue: Queue | undefined;
let queueConn: Redis | undefined;

export function ordersQueue(): Queue {
  if (queue) return queue;
  queueConn = createRedis();
  queue = new Queue(ORDERS_QUEUE, {
    connection: queueConn,
    prefix: ORDERS_PREFIX,
    defaultJobOptions: {
      removeOnComplete: true,
      removeOnFail: 1000,
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
    },
  });
  return queue;
}

/**
 * Queues one advance for the order; a pending one for the same order absorbs the duplicate. A job that used all its
 * attempts keeps its id in the failed set and would absorb every later add, so it is removed first (r1b-ops-01).
 */
export async function enqueueAdvance(orderId: string): Promise<void> {
  const q = ordersQueue();
  const jobId = `adv-${orderId}`;
  const prev = await q.getJob(jobId);
  if (prev && (await prev.isFailed())) await prev.remove();
  await q.add(JOBS.advance, { orderId }, { jobId });
}

export async function sweepActive(): Promise<number> {
  const rows = await listByStatus([...ACTIVE]);
  for (const r of rows) await enqueueAdvance(r.id);
  // bulk batches whose rows moved without a roll-up (a crash between commit and roll-up) catch up here
  try {
    const { sweepBatches } = await import('../batches/rollup');
    await sweepBatches();
  } catch {
    // retried on the next sweep
  }
  return rows.length;
}

export async function processOrderJob(job: Job): Promise<unknown> {
  switch (job.name) {
    case JOBS.advance:
      return advanceOrder(String((job.data as { orderId?: unknown }).orderId ?? ''));
    case JOBS.sweep:
      return sweepActive();
    case JOBS.providerEvents:
      return drainProviderEvents();
    case JOBS.topups:
      return pollTopups();
    default:
      if (isSettlementJob(job.name)) return runSettlementJob(job);
      if (isWebhookJob(job.name)) return runWebhookJob(job);
      throw new Error(`unknown orders job ${job.name}`);
  }
}

export type OrderWorker = { worker: Worker; close(): Promise<void> };

/** Starts the worker and registers the repeating jobs (sweep, provider events, top-ups). Call from the worker role. */
export async function startOrderWorker(opts: { concurrency?: number } = {}): Promise<OrderWorker> {
  const q = ordersQueue();
  await q.upsertJobScheduler('orders-sweep', { every: orderSettings.sweepEveryMs }, { name: JOBS.sweep });
  await q.upsertJobScheduler(
    'orders-provider-events',
    { every: orderSettings.eventsEveryMs },
    { name: JOBS.providerEvents },
  );
  await q.upsertJobScheduler('orders-topups', { every: orderSettings.topupsEveryMs }, { name: JOBS.topups });
  await scheduleSettlementJobs(q);
  await scheduleWebhookJobs(q);
  const connection = createRedis();
  const worker = new Worker(ORDERS_QUEUE, processOrderJob, {
    connection,
    prefix: ORDERS_PREFIX,
    concurrency: opts.concurrency ?? 4,
  });
  worker.on('failed', (job, err) => logger.warn({ job: job?.name, err: err.message }, 'orders job failed'));
  return {
    worker,
    async close() {
      await worker.close();
      await connection.quit();
    },
  };
}

export async function closeOrdersQueue(): Promise<void> {
  const q = queue;
  const c = queueConn;
  queue = undefined;
  queueConn = undefined;
  if (q) await q.close();
  if (c) await c.quit();
}

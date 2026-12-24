import { type Job, type Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { closeQueues, getQueue, migrateLegacyQueue, QUEUE_PREFIX, type QueueName } from '../../lib/queue';
import { createRedis } from '../../lib/redis';
import { runInLane } from '../../lib/upstream';
import { isSettlementJob, runSettlementJob, scheduleSettlementJobs } from '../settlement/jobs';
import { isWebhookJob, runWebhookJob, scheduleWebhookJobs } from '../webhooks/jobs';
import { advanceOrder, orderSettings } from './advance';
import { drainProviderEvents } from './events';
import { listByStatus, listIssuedWithCreditedTopup } from './repository';
import { pollTopups } from './topups';

// BullMQ wiring for the order lane, split into three queues (lib/queue.ts) so that customer and public load cannot
// delay money work (security review r1b, area B):
//   money     advance, sweep, Provider events, settlement (upstream calls in the `fulfil` lane, lib/upstream.ts)
//   webhooks  emit, drain, sweep (webhooks/jobs.ts)
//   topups    the top-up status poller (its own Relay cap, the `topups` lane)
// Keys live under the `kestrel` prefix (BullMQ forbids ':' in queue names): kestrel:money:*, and so on.

export const ORDERS_PREFIX = QUEUE_PREFIX;
export const MONEY_QUEUE: QueueName = 'money';
export const WEBHOOKS_QUEUE: QueueName = 'webhooks';
export const TOPUPS_QUEUE: QueueName = 'topups';
export const JOBS = {
  advance: 'advance',
  sweep: 'sweep',
  providerEvents: 'provider-events',
  topups: 'topups',
} as const;

/** Job scheduler ids per queue (the pre-split ids on `orders` are removed at boot). */
export const SCHEDULERS = {
  money: [
    'money-sweep',
    'money-provider-events',
    'settlement-reconcile',
    'settlement-relay-refunds',
    'settlement-forget-emails',
    'settlement-late-payments',
  ],
  webhooks: ['webhooks-sweep'],
  topups: ['topups-poll'],
} as const;

/**
 * Statuses the sweep keeps moving (an expired order moves only on a late payment, late.ts; review is left for the
 * owner, but settlement/jobs.ts rechecks an unread invoice and a top-up credited late). An `issued` card order has no
 * deadline, so it is not
 * swept for ever: its top-up moves it on (advance.ts stepPaidTopup), and the sweep picks up only an issued card order
 * whose top-up is already fulfilled (a crash between the two moves).
 */
export const ACTIVE = ['built', 'landed', 'bridged', 'paid'] as const;

/** Injectable for the isolation property test. */
export const moneyDeps = {
  advance: (orderId: string): Promise<unknown> => advanceOrder(orderId),
  listActive: async (): Promise<{ id: string }[]> => [
    ...(await listByStatus([...ACTIVE])),
    ...(await listIssuedWithCreditedTopup()),
  ],
};

/** The queue each job name runs on. */
export function queueFor(jobName: string): QueueName | null {
  if (isWebhookJob(jobName)) return WEBHOOKS_QUEUE;
  if (jobName === JOBS.topups) return TOPUPS_QUEUE;
  if (
    jobName === JOBS.advance ||
    jobName === JOBS.sweep ||
    jobName === JOBS.providerEvents ||
    isSettlementJob(jobName)
  )
    return MONEY_QUEUE;
  return null;
}

export function moneyQueue(): Queue {
  return getQueue(MONEY_QUEUE);
}

/**
 * Queues one advance for the order; a pending one for the same order absorbs the duplicate. A job that used all its
 * attempts keeps its id in the failed set and would absorb every later add, so it is removed first (r1b-ops-01).
 */
export async function enqueueAdvance(orderId: string): Promise<void> {
  const q = moneyQueue();
  const jobId = `adv-${orderId}`;
  const prev = await q.getJob(jobId);
  if (prev && (await prev.isFailed())) await prev.remove();
  await q.add(JOBS.advance, { orderId }, { jobId });
}

export async function sweepActive(): Promise<number> {
  const rows = await moneyDeps.listActive();
  for (const r of rows) await enqueueAdvance(r.id);
  // bulk batches whose rows moved without a roll-up (a crash between commit and roll-up) catch up here
  try {
    const { sweepBatches } = await import('../batches/rollup');
    await sweepBatches();
  } catch {
    // retried on the next sweep
  }
  try {
    const { sendCardLinks } = await import('../delivery/service');
    await sendCardLinks();
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'card links deferred to the next sweep');
  }
  return rows.length;
}

/** Money jobs. Every upstream call inside counts against the fulfilment lane (never refused by public load). */
export function processMoneyJob(job: Job): Promise<unknown> {
  return runInLane('fulfil', async () => {
    switch (job.name) {
      case JOBS.advance:
        return moneyDeps.advance(String((job.data as { orderId?: unknown }).orderId ?? ''));
      case JOBS.sweep:
        return sweepActive();
      case JOBS.providerEvents:
        return drainProviderEvents();
      default:
        if (isSettlementJob(job.name)) return runSettlementJob(job);
        throw new Error(`unknown money job ${job.name}`);
    }
  });
}

export function processWebhookJob(job: Job): Promise<unknown> {
  return runInLane('public', () => runWebhookJob(job));
}

export function processTopupJob(job: Job): Promise<unknown> {
  if (job.name !== JOBS.topups) return Promise.reject(new Error(`unknown topups job ${job.name}`));
  return runInLane('topups', () => pollTopups());
}

/** Every job name, routed to its queue's processor (tests and one-off runs). */
export function processOrderJob(job: Job): Promise<unknown> {
  const q = queueFor(job.name);
  if (q === WEBHOOKS_QUEUE) return processWebhookJob(job);
  if (q === TOPUPS_QUEUE) return processTopupJob(job);
  return processMoneyJob(job);
}

/** Registers the repeating jobs on their queues (idempotent: upsert by scheduler id). */
export async function scheduleAll(): Promise<void> {
  const money = getQueue(MONEY_QUEUE);
  await money.upsertJobScheduler('money-sweep', { every: orderSettings.sweepEveryMs }, { name: JOBS.sweep });
  await money.upsertJobScheduler(
    'money-provider-events',
    { every: orderSettings.eventsEveryMs },
    { name: JOBS.providerEvents },
  );
  await scheduleSettlementJobs(money);
  await scheduleWebhookJobs(getQueue(WEBHOOKS_QUEUE));
  await getQueue(TOPUPS_QUEUE).upsertJobScheduler(
    'topups-poll',
    { every: orderSettings.topupsEveryMs },
    { name: JOBS.topups },
  );
}

export type OrderWorker = {
  /** The money worker (kept as `worker` for callers that watch money jobs). */
  worker: Worker;
  workers: Record<QueueName, Worker>;
  close(): Promise<void>;
};

/**
 * Empties the pre-split queue, registers the repeating jobs and starts one Worker per queue, each on its own Redis
 * connection with its own concurrency. Call from the worker role.
 */
export async function startOrderWorker(
  opts: { concurrency?: number; webhookConcurrency?: number; topupConcurrency?: number } = {},
): Promise<OrderWorker> {
  await migrateLegacyQueue(queueFor);
  await scheduleAll();
  const conns: Redis[] = [];
  const start = (name: QueueName, fn: (job: Job) => Promise<unknown>, concurrency: number) => {
    const connection = createRedis();
    conns.push(connection);
    const w = new Worker(name, fn, { connection, prefix: QUEUE_PREFIX, concurrency });
    w.on('failed', (job, err) =>
      logger.warn({ queue: name, job: job?.name, err: err.message }, 'job failed'),
    );
    return w;
  };
  const workers: Record<QueueName, Worker> = {
    money: start(MONEY_QUEUE, processMoneyJob, opts.concurrency ?? config.WORKER_MONEY_CONCURRENCY),
    webhooks: start(
      WEBHOOKS_QUEUE,
      processWebhookJob,
      opts.webhookConcurrency ?? config.WORKER_WEBHOOK_CONCURRENCY,
    ),
    topups: start(TOPUPS_QUEUE, processTopupJob, opts.topupConcurrency ?? config.WORKER_TOPUP_CONCURRENCY),
  };
  return {
    worker: workers.money,
    workers,
    async close() {
      await Promise.all(Object.values(workers).map((w) => w.close()));
      await Promise.all(conns.map((c) => c.quit().catch(() => {})));
    },
  };
}

/** Closes every queue handle this process opened (money, webhooks, topups). */
export async function closeOrdersQueue(): Promise<void> {
  await closeQueues();
}

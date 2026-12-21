import { type Job, type JobsOptions, Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { logger } from './logger';
import { createRedis } from './redis';

// The worker's queues (security review r1b, area B: no customer or public load may delay money work). Each queue has
// its own Worker, connection and concurrency, so a slow webhook endpoint or a top-up flood can only fill its own slots:
//   money     advance, sweep, Provider events, settlement      (keys kestrel:money:*)
//   webhooks  emit, drain, sweep                               (keys kestrel:webhooks:*)
//   topups    the top-up status poller                         (keys kestrel:topups:*)
// Before this split every job ran on one `orders` queue (kestrel:orders:*); migrateLegacyQueue empties it at boot.

export const QUEUE_PREFIX = 'kestrel';
export const QUEUE_NAMES = ['money', 'webhooks', 'topups'] as const;
export type QueueName = (typeof QUEUE_NAMES)[number];
/** The single queue every job used before the split. */
export const LEGACY_QUEUE = 'orders';

/** Injectable (tests compress the retry backoff along with the sweep interval). */
export const queueSettings = { backoffMs: 2000 };

function defaults(name: QueueName): JobsOptions {
  const keepFailed = name === 'topups' ? 100 : 1000;
  return {
    removeOnComplete: true,
    removeOnFail: keepFailed,
    attempts: name === 'topups' ? 1 : 3,
    backoff: { type: 'exponential', delay: queueSettings.backoffMs },
  };
}

const queues = new Map<QueueName, Queue>();
const connections = new Map<QueueName, Redis>();

export function getQueue(name: QueueName): Queue {
  const existing = queues.get(name);
  if (existing) return existing;
  const connection = createRedis();
  const queue = new Queue(name, { connection, prefix: QUEUE_PREFIX, defaultJobOptions: defaults(name) });
  queues.set(name, queue);
  connections.set(name, connection);
  return queue;
}

export function enqueue(name: QueueName, jobName: string, data: unknown, opts?: JobsOptions) {
  return getQueue(name).add(jobName, data, opts);
}

export async function closeQueues(): Promise<void> {
  const qs = [...queues.values()];
  const conns = [...connections.values()];
  queues.clear();
  connections.clear();
  const results = await Promise.allSettled([...qs.map((q) => q.close()), ...conns.map((c) => c.quit())]);
  const failure = results.find((r) => r.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

const MOVABLE = ['waiting', 'delayed', 'prioritized'] as const;

/**
 * Empties the pre-split `orders` queue: removes every job scheduler on it (the new queues register their own, so no
 * repeat job runs twice after a deploy) and moves its waiting and delayed jobs to the queue `route` names, keeping
 * job id, name, data and the time left. Jobs from a scheduler and jobs `route` does not place are dropped (the sweeps
 * re-create their work). Failed and completed jobs stay where they are. Safe to run on every boot.
 */
export async function migrateLegacyQueue(
  route: (jobName: string) => QueueName | null,
): Promise<{ schedulers: number; moved: number; dropped: number }> {
  const connection = createRedis();
  const old = new Queue(LEGACY_QUEUE, { connection, prefix: QUEUE_PREFIX });
  let schedulers = 0;
  let moved = 0;
  let dropped = 0;
  try {
    for (const s of await old.getJobSchedulers(0, -1)) {
      if (await old.removeJobScheduler(s.key)) schedulers++;
    }
    const jobs: Job[] = await old.getJobs([...MOVABLE], 0, -1);
    for (const job of jobs) {
      if (!job?.id) continue;
      const target = job.id.startsWith('repeat:') ? null : route(job.name);
      if (target) {
        const due = job.timestamp + (job.opts.delay ?? 0);
        await getQueue(target).add(job.name, job.data, {
          jobId: job.id,
          delay: Math.max(0, due - Date.now()),
          ...(job.opts.attempts ? { attempts: job.opts.attempts } : {}),
        });
        moved++;
      } else dropped++;
      await job.remove().catch(() => {});
    }
    if (schedulers || moved || dropped)
      logger.info({ schedulers, moved, dropped }, 'legacy orders queue emptied into money, webhooks, topups');
    return { schedulers, moved, dropped };
  } finally {
    await old.close();
    await connection.quit();
  }
}

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Job, Worker } from 'bullmq';
import { sendAlert } from './alerts';
import { logger } from './logger';

// Liveness for the worker role. The heartbeat is a file the worker rewrites every 30 s; kestrel-watch (a systemd timer
// that needs neither Redis nor Postgres) alerts when it goes quiet. Exhausted money jobs alert from the worker itself.

export const HEARTBEAT_EVERY_MS = 30_000;

/** Writes `{ at, pid }` to the file now and every 30 s. Returns a stop function. An empty path turns it off. */
export function startHeartbeat(file: string, everyMs = HEARTBEAT_EVERY_MS): () => void {
  if (!file) return () => {};
  const beat = () => {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid })}\n`);
    } catch (err) {
      logger.warn({ err: String(err), file }, 'worker heartbeat not written');
    }
  };
  beat();
  const t = setInterval(beat, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}

/** Jobs whose final failure a person must hear about (they move or settle money, on the `money` queue). */
const MONEY_JOB = /^(advance|settlement|sweep$|provider-events$)/;

/**
 * Alerts once per order (then at most hourly, by the alert key) when an advance, sweep, Provider events or settlement
 * job used all its attempts. The sweep re-queues the order; this tells a person it is not moving. Attach it to every
 * queue's worker (money, webhooks, topups): only money jobs alert.
 */
export function alertOnExhaustedJobs(worker: Pick<Worker, 'on'>): void {
  worker.on('failed', (job: Job | undefined, err: Error) => {
    if (!job || !MONEY_JOB.test(job.name)) return;
    const attempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < attempts) return;
    const orderId = String((job.data as { orderId?: unknown } | undefined)?.orderId ?? '');
    void sendAlert(
      `orders:job-failed:${job.name}${orderId ? `:${orderId}` : ''}`,
      'critical',
      `Order job failed ${attempts} times: ${job.name}${orderId ? ` for ${orderId}` : ''}. The sweep retries it; do not pay or issue by hand.`,
      { job: job.name, orderId: orderId || undefined, error: err.message.slice(0, 200) },
    );
  });
}

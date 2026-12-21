import type { Job, Queue } from 'bullmq';
import { sweepRelayRefunds } from '../orders/relay-refund';
import { runReconcile } from './reconcile';

// Settlement jobs on the existing orders queue (kestrel:orders:*). The orders worker wires them with two lines:
//   in startOrderWorker, after the other schedulers:  await scheduleSettlementJobs(q);
//   in processOrderJob, first line of `default:`:      if (isSettlementJob(job.name)) return runSettlementJob(job);

export const SETTLEMENT_JOBS = {
  /** Daily reconciliation (spec section 6). */
  reconcile: 'settlement-reconcile',
  /** Review orders a matched Relay refund can close (same strict match as the worker's landed step). */
  relayRefunds: 'settlement-relay-refunds',
} as const;

export const settlementSchedule = {
  /** 00:15 UTC every day: the window is the 25 hours before the run. */
  reconcilePattern: '15 0 * * *',
  relayRefundsEveryMs: 5 * 60_000,
};

const NAMES: ReadonlySet<string> = new Set(Object.values(SETTLEMENT_JOBS));

export function isSettlementJob(name: string): boolean {
  return NAMES.has(name);
}

export async function runSettlementJob(job: Pick<Job, 'name'>): Promise<unknown> {
  switch (job.name) {
    case SETTLEMENT_JOBS.reconcile: {
      const r = await runReconcile();
      // the job result stays small; the full report is in Redis (reconcileSettings.lastReportKey)
      return { ok: r.ok, mismatches: r.mismatches.length, stuck: r.stuck.length, window: r.window };
    }
    case SETTLEMENT_JOBS.relayRefunds:
      return sweepRelayRefunds();
    default:
      throw new Error(`unknown settlement job ${job.name}`);
  }
}

/** Registers the repeating settlement jobs (idempotent: upsert by scheduler id). */
export async function scheduleSettlementJobs(q: Queue): Promise<void> {
  await q.upsertJobScheduler(
    'settlement-reconcile',
    { pattern: settlementSchedule.reconcilePattern, tz: 'UTC' },
    { name: SETTLEMENT_JOBS.reconcile, opts: { attempts: 2 } },
  );
  await q.upsertJobScheduler(
    'settlement-relay-refunds',
    { every: settlementSchedule.relayRefundsEveryMs },
    { name: SETTLEMENT_JOBS.relayRefunds },
  );
}

import type { Job, Queue } from 'bullmq';
import { logger } from '../../lib/logger';
import { forgetUnpaidEmails } from '../batches/service';
import { recheckReviews } from '../orders/advance';
import { searchLatePayments } from '../orders/late';
import { sweepRelayRefunds } from '../orders/relay-refund';
import { runReconcile } from './reconcile';

// Settlement jobs on the money queue (kestrel:money:*, lib/queue.ts), never behind webhook or top-up work. The orders
// worker wires them: scheduleAll() calls scheduleSettlementJobs(moneyQueue), and processMoneyJob runs them.

export const SETTLEMENT_JOBS = {
  /** Daily reconciliation (spec section 6). */
  reconcile: 'settlement-reconcile',
  /** Review orders a matched Relay refund can close (same strict match as the worker's landed step). */
  relayRefunds: 'settlement-relay-refunds',
  /** Emails of bulk uploads nobody paid (batches/service.ts UNPAID_EMAIL_DAYS). */
  forgetEmails: 'settlement-forget-emails',
  /** Payments mined after their order expired (orders/late.ts). */
  latePayments: 'settlement-late-payments',
} as const;

export const settlementSchedule = {
  /** 00:15 UTC every day: the window is the 25 hours before the run. */
  reconcilePattern: '15 0 * * *',
  relayRefundsEveryMs: 5 * 60_000,
  forgetEmailsEveryMs: 60 * 60_000,
  latePaymentsEveryMs: 5 * 60_000,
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
    case SETTLEMENT_JOBS.relayRefunds: {
      // the other reviews the worker may move by itself: an invoice it could not read, a top-up credited after the wait
      try {
        await recheckReviews();
      } catch (err) {
        logger.warn({ err: (err as Error).message }, 'review recheck deferred to the next run');
      }
      return sweepRelayRefunds();
    }
    case SETTLEMENT_JOBS.forgetEmails: {
      const uploads = await forgetUnpaidEmails();
      if (uploads > 0) logger.info({ uploads }, 'emails of unpaid bulk uploads deleted');
      return { uploads };
    }
    case SETTLEMENT_JOBS.latePayments:
      return searchLatePayments();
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
  await q.upsertJobScheduler(
    'settlement-forget-emails',
    { every: settlementSchedule.forgetEmailsEveryMs },
    { name: SETTLEMENT_JOBS.forgetEmails },
  );
  await q.upsertJobScheduler(
    'settlement-late-payments',
    { every: settlementSchedule.latePaymentsEveryMs },
    { name: SETTLEMENT_JOBS.latePayments },
  );
}

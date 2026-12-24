import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { getDb } from '../../db/client';
import { type BatchStatus, batches } from '../../db/schema';
import { logger } from '../../lib/logger';
import { emitBatchCompleted } from '../webhooks/events';
import { type RowState, rowViews } from './service';

// The batch status rolls up from its rows' orders and cards. Called after every move of a batch order (orders
// repository), after a card status change, and by the orders sweep. When every row is terminal the batch is final
// (completed, partial or failed) and batch.completed is emitted exactly once: completed_at is set by a conditional
// update, and only the caller that set it emits. A final batch whose payment is found after its rows expired
// (orders/late.ts) reads `delivering` while a row is in review, and is final again after it; nothing is emitted again.

const TERMINAL: ReadonlySet<RowState> = new Set(['delivered', 'failed', 'invalid']);

/** What the rows say, or null while no row has an order yet (the stored pre-payment status stands). */
export function rollupStatus(states: RowState[]): { status: BatchStatus; ok: number; failed: number } | null {
  const paidFor = states.filter((s) => s !== 'invalid' && s !== 'ready');
  if (paidFor.length === 0) return null;
  const ok = states.filter((s) => s === 'delivered').length;
  const failed = states.filter((s) => s === 'failed' || s === 'invalid').length;
  if (states.every((s) => TERMINAL.has(s)))
    return { status: ok === states.length ? 'completed' : ok === 0 ? 'failed' : 'partial', ok, failed };
  if (states.some((s) => s === 'delivering' || s === 'delivered' || s === 'review'))
    return { status: 'delivering', ok, failed };
  if (states.some((s) => s === 'paid')) return { status: 'paid', ok, failed };
  return { status: 'awaiting_payment', ok, failed };
}

export async function rollupBatch(batchId: string): Promise<BatchStatus | null> {
  const db = getDb();
  const [b] = await db.select().from(batches).where(eq(batches.id, batchId));
  if (!b) return null;
  const views = await rowViews(batchId);
  const next = rollupStatus(views.map((v) => v.status));
  if (!next) return b.status;
  if (b.completedAt) {
    // final: only a row in review opens it again, and only a batch opened so closes again
    const reopened = b.status === 'delivering';
    if (!reopened && !views.some((v) => v.status === 'review')) return b.status;
    await db
      .update(batches)
      .set({ status: next.status, ok: next.ok, failed: next.failed, updatedAt: new Date() })
      .where(and(eq(batches.id, batchId), eq(batches.status, b.status)));
    return next.status;
  }
  const final = next.status === 'completed' || next.status === 'partial' || next.status === 'failed';
  const now = new Date();
  if (!final) {
    if (next.status !== b.status || next.ok !== b.ok || next.failed !== b.failed)
      await db
        .update(batches)
        .set({ status: next.status, ok: next.ok, failed: next.failed, updatedAt: now })
        .where(and(eq(batches.id, batchId), isNull(batches.completedAt)));
    return next.status;
  }
  const won = await db
    .update(batches)
    .set({ status: next.status, ok: next.ok, failed: next.failed, completedAt: now, updatedAt: now })
    .where(and(eq(batches.id, batchId), isNull(batches.completedAt)))
    .returning({ id: batches.id });
  if (won.length === 1) {
    logger.info({ batchId, status: next.status, ok: next.ok, failed: next.failed }, 'batch final');
    await emitBatchCompleted({
      orgId: b.orgId,
      batchId,
      status: next.status,
      rows: b.rows,
      ok: next.ok,
      failed: next.failed,
      at: now,
    });
  }
  return next.status;
}

/** The orders sweep: every paid-for batch that is not final yet. */
export async function sweepBatches(): Promise<number> {
  const open: BatchStatus[] = ['awaiting_payment', 'paid', 'delivering'];
  const rows = await getDb()
    .select({ id: batches.id })
    .from(batches)
    .where(and(inArray(batches.status, open), isNotNull(batches.payHash), isNull(batches.completedAt)));
  for (const r of rows) await rollupBatch(r.id);
  return rows.length;
}

import { and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { config } from '../../config';
import { type DbOrTx, getDb } from '../../db/client';
import { paymentClaims, paymentHints } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { getRedis } from '../../lib/redis';
import type { ClaimSpec } from './attribution';

// Hints and claims (security review r1b-money-01..03). A hint is a transaction hash someone reported for an order or a
// batch: bounded, never exclusive, never decisive. A claim is an on-chain log the matcher used to land an order: one
// row per (chain, tx, log index), so a log pays at most one order or batch, ever.

export type Target = { orderId: string; batchId?: undefined } | { batchId: string; orderId?: undefined };
export type ClaimRow = typeof paymentClaims.$inferSelect;
export type HintRow = typeof paymentHints.$inferSelect;

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const where = (t: Target) =>
  t.orderId ? eq(paymentHints.orderId, t.orderId) : eq(paymentHints.batchId, t.batchId as string);

/** Settings tests may change. */
export const hintSettings = {
  max: () => config.PAYMENT_HINTS_MAX,
  deadSec: () => config.PAYMENT_HINT_DEAD_SEC,
  /** The clock hints are stamped with; the worker points it at its own clock so ages agree. */
  now: () => Date.now(),
};

/**
 * Stores transaction hashes as hints for an order or a batch. A hash already stored is left as it is. Past the cap the
 * oldest hint that is not proven ours is dropped (dead ones first), so junk can never push out the real payment once
 * the worker has seen it. Returns the hashes now stored.
 */
export async function addHints(
  t: Target,
  hashes: string[],
  opts: { userOpHash?: string } = {},
  db: DbOrTx = getDb(),
): Promise<string[]> {
  const clean = [...new Set(hashes.map((h) => h.toLowerCase()))];
  if (clean.some((h) => !TX_HASH.test(h))) throw new AppError('VALIDATION', 'Bad transaction hash.');
  return db.transaction(async (tx) => {
    for (const h of clean)
      await tx
        .insert(paymentHints)
        .values({
          orderId: t.orderId ?? null,
          batchId: t.batchId ?? null,
          txHash: h,
          userOpHash: opts.userOpHash?.toLowerCase() ?? null,
          createdAt: new Date(hintSettings.now()),
        })
        .onConflictDoNothing();
    const rows = await tx.select().from(paymentHints).where(where(t)).orderBy(asc(paymentHints.id));
    const over = rows.length - hintSettings.max();
    if (over > 0) {
      const rank = (r: HintRow) => (r.state === 'dead' ? 0 : r.state === 'new' ? 1 : 2);
      const drop = rows
        .filter((r) => r.state !== 'ours')
        .sort((a, b) => rank(a) - rank(b) || Number(a.id - b.id))
        .slice(0, over)
        .map((r) => r.id);
      if (drop.length) await tx.delete(paymentHints).where(inArray(paymentHints.id, drop));
    }
    const kept = await tx.select({ h: paymentHints.txHash }).from(paymentHints).where(where(t));
    return kept.map((r) => r.h);
  });
}

/** Hints the worker should read, newest first (dead ones are skipped). */
export async function liveHints(t: Target, db: DbOrTx = getDb()): Promise<HintRow[]> {
  const rows = await db
    .select()
    .from(paymentHints)
    .where(and(where(t), ne(paymentHints.state, 'dead')))
    .orderBy(asc(paymentHints.id));
  return rows.reverse();
}

export async function setHintState(
  t: Target,
  txHashes: string[],
  state: HintRow['state'],
  db: DbOrTx = getDb(),
): Promise<void> {
  if (!txHashes.length) return;
  await db
    .update(paymentHints)
    .set({ state, checkedAt: new Date() })
    .where(
      and(
        where(t),
        inArray(
          paymentHints.txHash,
          txHashes.map((h) => h.toLowerCase()),
        ),
      ),
    );
}

/** Claims already held on these transactions, by `${tx}:${logIndex}`. */
export async function claimsOnTxs(chainId: number, txHashes: string[], db: DbOrTx = getDb()) {
  const m = new Map<string, ClaimRow>();
  if (!txHashes.length) return m;
  const rows = await db
    .select()
    .from(paymentClaims)
    .where(
      and(
        eq(paymentClaims.chainId, chainId),
        inArray(paymentClaims.txHash, [...new Set(txHashes.map((h) => h.toLowerCase()))]),
      ),
    );
  for (const r of rows) m.set(`${r.txHash}:${r.logIndex}`, r);
  return m;
}

export async function claimsForOrder(orderId: string, db: DbOrTx = getDb()): Promise<ClaimRow[]> {
  return db.select().from(paymentClaims).where(eq(paymentClaims.orderId, orderId));
}

export async function claimsForOrders(orderIds: string[], db: DbOrTx = getDb()): Promise<ClaimRow[]> {
  if (!orderIds.length) return [];
  return db.select().from(paymentClaims).where(inArray(paymentClaims.orderId, orderIds));
}

export async function claimsForBatch(batchId: string, db: DbOrTx = getDb()): Promise<ClaimRow[]> {
  return db.select().from(paymentClaims).where(eq(paymentClaims.batchId, batchId));
}

export class ClaimConflict extends Error {
  constructor(
    public readonly txHash: string,
    public readonly logIndex: number,
  ) {
    super(`On-chain log ${txHash}:${logIndex} already pays another order or batch.`);
    this.name = 'ClaimConflict';
  }
}

/**
 * Writes the claims of one landing, inside the caller's transaction (the landed move). A log already claimed by the
 * same owner (this order, or a sibling row of the same batch claimed it for this row) is fine; one claimed by anyone
 * else throws ClaimConflict, which rolls the whole move back.
 */
export async function insertClaims(
  tx: DbOrTx,
  claims: ClaimSpec[],
  o: { chainId: number; asset: 'USDG' | 'ETH'; source: ClaimRow['source']; batchId?: string | null },
): Promise<void> {
  for (const c of claims) {
    const [row] = await tx
      .insert(paymentClaims)
      .values({
        chainId: o.chainId,
        txHash: c.txHash.toLowerCase(),
        logIndex: c.logIndex,
        kind: c.kind,
        orderId: c.orderId,
        batchId: o.batchId ?? null,
        amount: c.amount,
        asset: o.asset,
        source: o.source,
        block: c.block,
      })
      .onConflictDoNothing()
      .returning({ id: paymentClaims.id });
    if (row) continue;
    const [held] = await tx
      .select()
      .from(paymentClaims)
      .where(
        and(
          eq(paymentClaims.chainId, o.chainId),
          eq(paymentClaims.txHash, c.txHash.toLowerCase()),
          eq(paymentClaims.logIndex, c.logIndex),
        ),
      );
    const same =
      held &&
      held.kind === c.kind &&
      (held.orderId ?? null) === (c.orderId ?? null) &&
      (held.batchId ?? null) === (o.batchId ?? null);
    if (!same) throw new ClaimConflict(c.txHash, c.logIndex);
  }
}

/** True when a claim at this key belongs to someone other than the given order / batch. */
export const heldByOther = (
  held: ClaimRow | undefined,
  me: { orderId?: string | null; batchId?: string | null },
) =>
  !!held &&
  !(
    (me.batchId && held.batchId === me.batchId) ||
    (me.orderId && held.orderId === me.orderId && !held.batchId)
  );

/** Counts used by reconciliation: claims per order and kind. */
export async function claimCounts(orderIds: string[], db: DbOrTx = getDb()) {
  const m = new Map<string, { deposit: number; fee: number; batchFee: boolean }>();
  if (!orderIds.length) return m;
  const rows = await db
    .select({
      orderId: paymentClaims.orderId,
      batchId: paymentClaims.batchId,
      kind: paymentClaims.kind,
      n: sql<number>`count(*)::int`,
    })
    .from(paymentClaims)
    .where(or(inArray(paymentClaims.orderId, orderIds)))
    .groupBy(paymentClaims.orderId, paymentClaims.batchId, paymentClaims.kind);
  for (const r of rows) {
    if (!r.orderId) continue;
    const e = m.get(r.orderId) ?? { deposit: 0, fee: 0, batchFee: false };
    if (r.kind === 'deposit') e.deposit += r.n;
    else e.fee += r.n;
    m.set(r.orderId, e);
  }
  return m;
}

/**
 * Per order or batch hint posts per minute (Redis counter). Past the budget the caller still answers 202 but stores
 * nothing; a Redis failure allows the post (hints decide nothing, the cap above still bounds them).
 */
export async function hintBudget(key: string): Promise<boolean> {
  try {
    const k = `kestrel:hints:${key}:${Math.floor(hintSettings.now() / 60_000)}`;
    const redis = getRedis();
    const n = await redis.incr(k);
    if (n === 1) await redis.expire(k, 120);
    return n <= config.PAYMENT_HINTS_PER_MIN;
  } catch {
    return true;
  }
}

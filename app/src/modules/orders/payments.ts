import { createHash } from 'node:crypto';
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
  /** Hints kept per source (MON-L3: per poster, not per order). */
  max: () => config.PAYMENT_HINTS_MAX,
  /**
   * Hints kept per order or batch across the sources other than its own buyer's (the largest, then the stalest,
   * source gives way first). The buyer's own source is not counted here: its `max` slots are reserved.
   */
  total: () => config.PAYMENT_HINTS_MAX * 8,
  /** Hint posts per minute per order or batch and per source. */
  perSourcePerMin: () => config.PAYMENT_HINTS_PER_MIN,
  /** Hint posts per minute per order or batch from all sources but the buyer's own, together. */
  othersPerMin: () => config.PAYMENT_HINTS_PER_MIN * 8,
  deadSec: () => config.PAYMENT_HINT_DEAD_SEC,
  /** The clock hints are stamped with; the worker points it at its own clock so ages agree. */
  now: () => Date.now(),
};

const rank = (r: HintRow) => (r.state === 'dead' ? 0 : r.state === 'new' ? 1 : 2);
/** The `n` hints of `rows` to drop first: never one proven ours; dead ones, then the oldest. */
const dropOrder = (rows: HintRow[], n: number) =>
  rows
    .filter((r) => r.state !== 'ours')
    .sort((a, b) => rank(a) - rank(b) || Number(a.id - b.id))
    .slice(0, Math.max(n, 0));

/** The order's or batch's own buyer source (MON-L3): who asked for it. Empty or missing means none is known. */
const isOwn = (source: string, own: string | null | undefined) => !!own && source === own;

/**
 * Stores transaction hashes as hints for an order or a batch, under the poster's source. A hash this source already
 * stored is left as it is. Audit MON-L3: the window is per source. Past `max` for this source, its own oldest hint
 * that is not proven ours is dropped (dead ones first), so one source's junk never pushes out another source's
 * hint (an ETH fee that is not mined yet has only its hint). `own` is the source that asked for the order or batch
 * (the quote's client network; the batch's creator): its `max` slots are reserved and only its own posts can replace
 * them. Past `total` for the other sources together, the one holding the most hints gives way (on a tie, the one
 * whose newest hint is oldest), and the poster's own source only when no other can. Returns the hashes of this source that
 * are stored once the call returns: the caller reports `stored` only for those.
 */
export async function addHints(
  t: Target,
  hashes: string[],
  opts: { userOpHash?: string; source?: string; own?: string | null } = {},
  db: DbOrTx = getDb(),
): Promise<string[]> {
  const clean = [...new Set(hashes.map((h) => h.toLowerCase()))];
  if (clean.some((h) => !TX_HASH.test(h))) throw new AppError('VALIDATION', 'Bad transaction hash.');
  const source = opts.source ?? '';
  return db.transaction(async (tx) => {
    for (const h of clean)
      await tx
        .insert(paymentHints)
        .values({
          orderId: t.orderId ?? null,
          batchId: t.batchId ?? null,
          txHash: h,
          source,
          userOpHash: opts.userOpHash?.toLowerCase() ?? null,
          createdAt: new Date(hintSettings.now()),
        })
        .onConflictDoNothing();
    let rows = await tx.select().from(paymentHints).where(where(t)).orderBy(asc(paymentHints.id));
    const mine = rows.filter((r) => r.source === source);
    const drop = new Set(dropOrder(mine, mine.length - hintSettings.max()).map((r) => r.id));
    // the buyer's own source holds reserved slots: other sources' overflow never counts or evicts them
    rows = rows.filter((r) => !drop.has(r.id) && !isOwn(r.source, opts.own));
    while (rows.length > hintSettings.total()) {
      const by = new Map<string, HintRow[]>();
      for (const r of rows) by.set(r.source, [...(by.get(r.source) ?? []), r]);
      const newest = (g: HintRow[]) => Number((g[g.length - 1] as HintRow).id);
      const open = [...by.entries()].filter(([, g]) => dropOrder(g, 1).length > 0);
      // the poster's own new hints give way last: the answer reports what this post keeps
      const others = open.filter(([s]) => s !== source);
      const [, biggest] = (others.length ? others : open).sort(
        ([, a], [, b]) => b.length - a.length || newest(a) - newest(b),
      )[0] ?? [null, null];
      const gone = biggest ? dropOrder(biggest, 1)[0] : undefined;
      if (!gone) break;
      drop.add(gone.id);
      rows = rows.filter((r) => r.id !== gone.id);
    }
    if (drop.size) await tx.delete(paymentHints).where(inArray(paymentHints.id, [...drop]));
    const kept = await tx
      .select({ h: paymentHints.txHash })
      .from(paymentHints)
      .where(and(where(t), eq(paymentHints.source, source)));
    return kept.map((r) => r.h);
  });
}

/**
 * Hints the worker should read (dead ones are skipped). MON-L3: fair across sources, so one source's junk cannot
 * crowd the read window either: the buyer's own source (`own`) first, then each other source's newest hint, sources
 * in the order they first reported, then each source's next newest, and so on.
 */
export async function liveHints(t: Target, db: DbOrTx = getDb(), own?: string | null): Promise<HintRow[]> {
  const rows = await db
    .select()
    .from(paymentHints)
    .where(and(where(t), ne(paymentHints.state, 'dead')))
    .orderBy(asc(paymentHints.id));
  const firstSeen = await db
    .select({ source: paymentHints.source, first: sql<string>`min(${paymentHints.id})::text` })
    .from(paymentHints)
    .where(where(t))
    .groupBy(paymentHints.source);
  const order = new Map(firstSeen.map((f) => [f.source, BigInt(f.first)]));
  const by = new Map<string, HintRow[]>();
  for (const r of [...rows].reverse()) by.set(r.source, [...(by.get(r.source) ?? []), r]);
  const groups = [...by.entries()]
    .sort(
      ([a], [b]) =>
        Number(isOwn(b, own)) - Number(isOwn(a, own)) || Number((order.get(a) ?? 0n) - (order.get(b) ?? 0n)),
    )
    .map(([s, g]) => ({ own: isOwn(s, own), g }));
  const out: HintRow[] = [];
  // the buyer's own hints all come first; the rest round robin
  for (const { own: o, g } of groups) if (o) out.push(...g);
  const rest = groups.filter((x) => !x.own).map((x) => x.g);
  for (let i = 0; out.length < rows.length; i++) for (const g of rest) if (g[i]) out.push(g[i] as HintRow);
  return out;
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
    else if (r.kind === 'fee') e.fee += r.n;
    m.set(r.orderId, e);
  }
  return m;
}

/**
 * Hint post budget (Redis counters, per minute). MON-L3: every source has its own budget per order or batch, so junk
 * from other sources never uses up the buyer's; the sources other than the buyer's own (`isOwnSource`) also share one
 * ceiling per order, which bounds the work strangers can cause. The buyer's own source is held only to its own
 * budget. Past a budget the caller still answers 202 but stores nothing (`stored: false`); a Redis failure allows
 * the post (hints decide nothing, the caps in addHints still bound them).
 */
export async function hintBudget(key: string, source = '', isOwnSource = false): Promise<boolean> {
  try {
    const minute = Math.floor(hintSettings.now() / 60_000);
    const redis = getRedis();
    const hit = async (k: string) => {
      const n = await redis.incr(k);
      if (n === 1) await redis.expire(k, 120);
      return n;
    };
    const src = createHash('sha256').update(source).digest('hex').slice(0, 32);
    if ((await hit(`kestrel:hints:${key}:src:${src}:${minute}`)) > hintSettings.perSourcePerMin())
      return false;
    if (isOwnSource) return true;
    return (await hit(`kestrel:hints:${key}:others:${minute}`)) <= hintSettings.othersPerMin();
  } catch {
    return true;
  }
}

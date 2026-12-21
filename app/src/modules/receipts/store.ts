import { and, asc, desc, eq, gte, isNotNull, lt, sql } from 'drizzle-orm';
import { zeroHash } from 'viem';
import { type DbOrTx, getDb } from '../../db/client';
import { orders, type ReceiptHourStatus, receiptHours, receiptLeaves } from '../../db/schema';
import { hourRoot, type ReceiptFields, receiptLeaf } from './leaf';

// Sealed hours and their leaves. Sealing is the only writer of receipt_leaves and runs under one transaction-scoped
// advisory lock, so two workers can never seal the same hour or put one order in two hours.

export type HourRow = typeof receiptHours.$inferSelect;
export type LeafRow = { orderId: string; hour: number; leaf: string; fields: ReceiptFields };

/** pg_advisory_xact_lock key of the seal ("kestrel receipts" in ASCII, folded to a positive int64). */
const SEAL_LOCK = 0x6b65737472656370n;
const INSERT_CHUNK = 500;

export const HOUR_SEC = 3600;
export const hourEnd = (hour: number) => new Date((hour + 1) * HOUR_SEC * 1000);

export async function getHour(hour: number, db: DbOrTx = getDb()): Promise<HourRow | null> {
  const [row] = await db.select().from(receiptHours).where(eq(receiptHours.hour, hour));
  return row ?? null;
}

/** The receipt of an order as built from its row (amounts in the pay unit; fee = total - amount in). */
export function fieldsOf(
  o: Pick<
    typeof orders.$inferSelect,
    'id' | 'payerAddress' | 'payWith' | 'amountIn' | 'total' | 'relayRequestId' | 'txHash' | 'landedAt'
  >,
  chainId: number,
): ReceiptFields {
  if (!o.landedAt) throw new Error(`receipt ${o.id}: not landed`);
  const fee = o.total - o.amountIn;
  if (fee < 0n) throw new Error(`receipt ${o.id}: total below amount in`);
  return {
    chainId,
    orderId: o.id,
    payer: o.payerAddress.toLowerCase(),
    payWith: o.payWith,
    amountIn: o.amountIn.toString(),
    fee: fee.toString(),
    relayRequestId: o.relayRequestId.toLowerCase(),
    txHash: (o.txHash ?? zeroHash).toLowerCase(),
    landedAt: Math.floor(o.landedAt.getTime() / 1000),
  };
}

/**
 * Seals `hour`: every landed order not in an earlier sealed hour whose landing time is before the end of `hour` gets
 * its leaf in this hour (late commits from earlier hours included, so nothing is ever left out), and the root of those
 * leaves is stored. Idempotent: an hour already sealed is returned as it is. Throws, sealing nothing, when a receipt
 * does not fit the leaf (the job alerts and waits).
 */
export async function sealHour(hour: number, chainId: number, db: DbOrTx = getDb()): Promise<HourRow> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SEAL_LOCK.toString()}::bigint)`);
    const existing = await getHour(hour, tx);
    if (existing) return existing;
    const rows = await tx
      .select({
        id: orders.id,
        payerAddress: orders.payerAddress,
        payWith: orders.payWith,
        amountIn: orders.amountIn,
        total: orders.total,
        relayRequestId: orders.relayRequestId,
        txHash: orders.txHash,
        landedAt: orders.landedAt,
      })
      .from(orders)
      .where(
        and(
          isNotNull(orders.landedAt),
          lt(orders.landedAt, hourEnd(hour)),
          sql`not exists (select 1 from ${receiptLeaves} l where l.order_id = ${orders.id})`,
        ),
      )
      .orderBy(asc(orders.id));
    const leaves = rows.map((o) => {
      const fields = fieldsOf(o, chainId);
      return { orderId: o.id, hour, leaf: receiptLeaf(fields) as string, fields };
    });
    const root = hourRoot(leaves.map((l) => l.leaf as `0x${string}`));
    const [row] = await tx.insert(receiptHours).values({ hour, root, leafCount: leaves.length }).returning();
    for (let i = 0; i < leaves.length; i += INSERT_CHUNK)
      await tx.insert(receiptLeaves).values(leaves.slice(i, i + INSERT_CHUNK));
    if (!row) throw new Error(`hour ${hour}: seal insert returned nothing`);
    // never seal an hour short (or empty) while a landed order before its end is still unassigned
    const [left] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(orders)
      .where(
        and(
          isNotNull(orders.landedAt),
          lt(orders.landedAt, hourEnd(hour)),
          sql`not exists (select 1 from ${receiptLeaves} l where l.order_id = ${orders.id})`,
        ),
      );
    if ((left?.n ?? 0) !== 0) throw new Error(`hour ${hour}: ${left?.n} landed orders left out of the seal`);
    return row;
  });
}

export async function leavesOf(hour: number, db: DbOrTx = getDb()): Promise<LeafRow[]> {
  const rows = await db
    .select()
    .from(receiptLeaves)
    .where(eq(receiptLeaves.hour, hour))
    .orderBy(asc(receiptLeaves.orderId));
  return rows.map((r) => ({
    orderId: r.orderId,
    hour: r.hour,
    leaf: r.leaf,
    fields: r.fields as ReceiptFields,
  }));
}

export async function getLeaf(orderId: string, db: DbOrTx = getDb()): Promise<LeafRow | null> {
  const [r] = await db.select().from(receiptLeaves).where(eq(receiptLeaves.orderId, orderId));
  return r ? { orderId: r.orderId, hour: r.hour, leaf: r.leaf, fields: r.fields as ReceiptFields } : null;
}

/**
 * Null when the stored row is what a seal writes (every leaf is the hash of its fields, the count matches and the
 * root is the root of those leaves); otherwise what is wrong. The job re-checks before every send.
 */
export async function hourProblem(row: HourRow, db: DbOrTx = getDb()): Promise<string | null> {
  const leaves = await leavesOf(row.hour, db);
  if (leaves.length !== row.leafCount) return `leaf_count ${row.leafCount} but ${leaves.length} leaves`;
  for (const l of leaves) {
    let h: string;
    try {
      h = receiptLeaf(l.fields);
    } catch (e) {
      return (e as Error).message;
    }
    if (h !== l.leaf.toLowerCase()) return `leaf of ${l.orderId} is not the hash of its fields`;
  }
  const want = hourRoot(leaves.map((l) => l.leaf as `0x${string}`));
  return want === row.root.toLowerCase() ? null : `root ${row.root} is not the root of its leaves (${want})`;
}

export async function setStatus(
  hour: number,
  status: ReceiptHourStatus,
  chainRoot: string,
  db: DbOrTx = getDb(),
): Promise<void> {
  const now = new Date();
  await db
    .update(receiptHours)
    .set({
      status,
      chainRoot: chainRoot.toLowerCase(),
      verifiedAt: now,
      ...(status === 'anchored' ? { anchoredAt: sql`coalesce(${receiptHours.anchoredAt}, now())` } : {}),
    })
    .where(eq(receiptHours.hour, hour));
}

export async function markVerified(hour: number, db: DbOrTx = getDb()): Promise<void> {
  await db.update(receiptHours).set({ verifiedAt: new Date() }).where(eq(receiptHours.hour, hour));
}

/** Stored before the transaction is broadcast, so a restart finds it and never sends a second one blindly. */
export async function recordSent(
  hour: number,
  txHash: string,
  nonce: number,
  raw: string,
  sentAt: Date = new Date(),
  db: DbOrTx = getDb(),
) {
  await db
    .update(receiptHours)
    .set({ txHash: txHash.toLowerCase(), txNonce: nonce, txRaw: raw, txSentAt: sentAt })
    .where(eq(receiptHours.hour, hour));
}

/** Only for a transaction that can no longer mine (reverted, refused by the node, or its nonce used by another). */
export async function clearSent(hour: number, db: DbOrTx = getDb()) {
  await db
    .update(receiptHours)
    .set({ txHash: null, txNonce: null, txRaw: null, txSentAt: null })
    .where(eq(receiptHours.hour, hour));
}

/** Sealed rows below the chain's next hour (anchored by an earlier run, a crash after send, or someone else). */
export async function sealedBelow(nextHour: number, limit: number, db: DbOrTx = getDb()): Promise<HourRow[]> {
  return db
    .select()
    .from(receiptHours)
    .where(and(eq(receiptHours.status, 'sealed'), lt(receiptHours.hour, nextHour)))
    .orderBy(asc(receiptHours.hour))
    .limit(limit);
}

/** Anchored rows from `fromHour` on, least recently verified first (the job re-reads a few each run). */
export async function anchoredToVerify(
  fromHour: number,
  limit: number,
  db: DbOrTx = getDb(),
): Promise<HourRow[]> {
  return db
    .select()
    .from(receiptHours)
    .where(and(eq(receiptHours.status, 'anchored'), gte(receiptHours.hour, fromHour)))
    .orderBy(sql`${receiptHours.verifiedAt} asc nulls first`, asc(receiptHours.hour))
    .limit(limit);
}

export async function mismatchedHours(db: DbOrTx = getDb()): Promise<HourRow[]> {
  return db
    .select()
    .from(receiptHours)
    .where(eq(receiptHours.status, 'mismatch'))
    .orderBy(asc(receiptHours.hour));
}

/** The latest hour the job saw anchored with its own root (null before the first). */
export async function lastAnchoredHour(db: DbOrTx = getDb()): Promise<number | null> {
  const [r] = await db
    .select({ hour: receiptHours.hour })
    .from(receiptHours)
    .where(eq(receiptHours.status, 'anchored'))
    .orderBy(desc(receiptHours.hour))
    .limit(1);
  return r?.hour ?? null;
}

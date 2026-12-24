import { and, eq, gte, inArray } from 'drizzle-orm';
import type { Hex } from 'viem';
import { getDb } from '../../db/client';
import { builtOps, orders } from '../../db/schema';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import type { LogReader } from '../relay/logs';
import { advanceOrder, alertLate, depositIdOf, orderDeps, orderSettings } from './advance';
import { depositEvents, ERC20_DEPOSIT_TOPIC, NATIVE_DEPOSIT_TOPIC } from './attribution';
import { getOrder } from './repository';

// Payments mined after their order expired (settlement/jobs.ts, every 5 minutes). One eth_getLogs over the blocks since
// the last run covers every order that expired in the last `days` days and every open one: the Relay deposit events in it
// are compared with those orders' deposit ids. A hit is only a place to look: it is kept in Redis (HELD) before the cursor moves on, and
// advance.ts stepExpired judges it with the matcher every payment goes through. Losing Redis loses the cursor and the
// hits together, and the next run starts again from the oldest of these orders.

/** The review reason of an order whose payment came after it expired. It is never issued on: refund it, or markDelivered. */
export const LATE_REASON = 'paid_after_expiry';

export const lateSettings = {
  /** How long after its invoice's expiry an order's deposit is still searched for. */
  days: 7,
  /** The search stays this far behind the head: a fee sent on its own just after its deposit is then on chain too. */
  lagSec: 120,
  /**
   * Blocks per eth_getLogs (halved for each failed run before this one, down to the size every order search uses), and
   * the most calls per run (a long gap is caught up over several runs).
   */
  chunkBlocks: 20_000,
  maxChunks: 20,
  /** Failed runs in a row before an alert (one hour). */
  alertAfterFails: 12,
  /** A payment that was found and is still not decided this long after is reported to a person. */
  stuckSec: 3600,
};

export const lateLagBlocks = () => BigInt(Math.ceil(lateSettings.lagSec * orderSettings.blocksPerSecMax()));

const cursorKey = () => `kestrel:late-payments:cursor:${orderSettings.chainId()}`;
const FAILS = 'kestrel:late-payments:fails';
/** Hash: `order id:transaction` -> when it was first held (ms), one field each, until it is decided. */
const HELD = 'kestrel:late-payments:held';
/** Set: held orders a person was already told about. */
const TOLD = 'kestrel:late-payments:told';
/** Set: held orders reported as undecided for too long (apart from TOLD: the review alert still goes out). */
const STUCK = 'kestrel:late-payments:stuck';

/** The held transactions of an order, oldest first. */
async function heldSince(orderId: string): Promise<{ txHash: string; at: number }[]> {
  return Object.entries(await getRedis().hgetall(HELD))
    .filter(([k]) => k.startsWith(`${orderId}:`))
    .map(([k, at]) => ({ txHash: k.slice(orderId.length + 1), at: Number(at) }))
    .sort((a, b) => a.at - b.at || (a.txHash < b.txHash ? -1 : 1));
}
export const heldPayment = async (orderId: string) => (await heldSince(orderId)).map((h) => h.txHash);
export async function holdPayment(orderId: string, txHashes: string[]): Promise<void> {
  for (const h of txHashes) await getRedis().hsetnx(HELD, `${orderId}:${h.toLowerCase()}`, orderDeps.now());
}
/** Drops the given transactions only: the search may have held another one since they were read. */
export async function releasePayment(orderId: string, txHashes: string[]): Promise<void> {
  const redis = getRedis();
  if (txHashes.length) await redis.hdel(HELD, ...txHashes.map((h) => `${orderId}:${h.toLowerCase()}`));
  if (!(await heldPayment(orderId)).length)
    await redis.multi().srem(TOLD, orderId).srem(STUCK, orderId).exec();
}
export const wasTold = async (orderId: string) => (await getRedis().sismember(TOLD, orderId)) === 1;
export const markTold = (orderId: string) => getRedis().sadd(TOLD, orderId);

/** The deposit events of a block range; a range the RPC refuses is halved, down to the size every order search uses. */
async function depositsIn(reader: LogReader, from: bigint, to: bigint): ReturnType<LogReader['getLogs']> {
  try {
    return await reader.getLogs({
      address: orderSettings.allowedDepositories(),
      topics: [[ERC20_DEPOSIT_TOPIC, NATIVE_DEPOSIT_TOPIC] as Hex[]],
      fromBlock: from,
      toBlock: to,
    });
  } catch (e) {
    if (to - from < BigInt(orderSettings.scanBlocks())) throw e;
    const mid = (from + to) / 2n;
    return [...(await depositsIn(reader, from, mid)), ...(await depositsIn(reader, mid + 1n, to))];
  }
}

/** One alert for an expired order whose payment was found and is still not decided (unreadable receipt, failing search). */
async function alertStuck(orderId: string): Promise<void> {
  const held = await heldSince(orderId);
  if (!held[0] || orderDeps.now() - held[0].at < lateSettings.stuckSec * 1000) return;
  if ((await wasTold(orderId)) || (await getRedis().sismember(STUCK, orderId))) return;
  await orderDeps.alert(
    `late-payment-stuck:${orderId}`,
    'critical',
    'A payment of an expired order was found but cannot be settled.',
    { orderId, txHash: held.map((h) => h.txHash).join(', ') },
  );
  await getRedis().sadd(STUCK, orderId);
}

/** Reads the blocks since the last run once and holds every deposit of an open or recently expired order. */
async function scanNewBlocks(): Promise<number> {
  const now = orderDeps.now();
  // an open (built) order is watched too: the cursor passes its payment only once, and the built step can miss it (it
  // looks back a few minutes only). Its hit is held until the order lands or expires.
  const rows = await getDb()
    .select({
      id: orders.id,
      payer: orders.payerAddress,
      payWith: orders.payWith,
      amountIn: orders.amountIn,
      createdAt: orders.createdAt,
      calls: builtOps.calls,
    })
    .from(orders)
    .innerJoin(builtOps, eq(builtOps.orderId, orders.id))
    .where(
      and(
        inArray(orders.status, ['expired', 'built']),
        // an hour more, so the last blocks of the 7 days are read too (the lag, a run or two missed)
        gte(orders.invoiceExpiresAt, new Date(now - lateSettings.days * 86_400_000 - 3600_000)),
      ),
    );
  if (!rows.length) return 0;
  const watched = new Map(rows.map((r) => [depositIdOf(r), r]));
  const redis = getRedis();
  const reader = orderDeps.logs();
  const to = (await reader.getBlockNumber()) - lateLagBlocks();
  // no cursor, or one from before these orders: start before the oldest was built (an upper bound of blocks)
  const oldest = Math.min(...rows.map((r) => r.createdAt.getTime()));
  const back =
    Math.ceil(((now - oldest) / 1000) * orderSettings.blocksPerSecMax()) + orderSettings.scanBlocks();
  let from = to - BigInt(back) > 0n ? to - BigInt(back) : 0n;
  const cursor = await redis.get(cursorKey());
  if (cursor !== null && BigInt(cursor) >= from) from = BigInt(cursor) + 1n;
  // a range that failed is not asked again at once (the RPC cools down): the next run asks for a smaller one
  const fails = Number((await redis.get(FAILS)) ?? 0);
  const chunk = Math.max(orderSettings.scanBlocks(), Math.floor(lateSettings.chunkBlocks / 2 ** fails));
  const usdg = orderSettings.usdg().toLowerCase();
  let found = 0;
  for (let i = 0; i < lateSettings.maxChunks && from <= to; i++) {
    let end = from + BigInt(chunk) - 1n;
    if (end > to) end = to;
    const hits = new Map<string, string[]>();
    for (const e of depositEvents(await depositsIn(reader, from, end), orderSettings.allowedDepositories())) {
      const o = watched.get(e.id);
      // anyone can name an order's id and payer in a deposit, of any token; only one of the whole amount in the order's
      // own asset is worth a look
      if (!o || e.from.toLowerCase() !== o.payer || e.amount !== o.amountIn) continue;
      if (o.payWith === 'ETH' ? e.token !== null : e.token?.toLowerCase() !== usdg) continue;
      hits.set(o.id, [...(hits.get(o.id) ?? []), e.txHash]);
    }
    for (const [id, txs] of hits) await holdPayment(id, txs);
    found += hits.size;
    await redis.set(cursorKey(), end.toString());
    from = end + 1n;
  }
  return found;
}

/** The whole check: new blocks once, then every held payment through its order's own step. */
export async function searchLatePayments(): Promise<{ found: number; moved: number }> {
  const redis = getRedis();
  let found = 0;
  try {
    found = await scanNewBlocks();
    await redis.del(FAILS);
  } catch (e) {
    // the cursor stays where the last good read ended; the next run reads on from there
    const fails = await redis.incr(FAILS);
    logger.warn({ err: (e as Error).message, fails }, 'late payment search failed; will retry');
    if (fails >= lateSettings.alertAfterFails)
      await orderDeps.alert(
        'late-payment-search',
        'warning',
        'The search for payments of expired orders fails.',
        {
          fails,
        },
      );
  }
  let moved = 0;
  for (const id of new Set((await redis.hkeys(HELD)).map((k) => k.split(':')[0] as string))) {
    let status: Awaited<ReturnType<typeof advanceOrder>> = null;
    try {
      status = await advanceOrder(id);
      if (status === null || status === 'built' || status === 'expired') continue;
      moved++;
      // still held after a move: the worker stopped between the move and its alert, or the order landed by itself
      const held = await heldPayment(id);
      if (!held.length) continue;
      const row = await getOrder(id);
      if (row?.status === 'review' && row.reviewReason === LATE_REASON && !(await wasTold(id)))
        await alertLate(row);
      await releasePayment(id, held);
    } catch (err) {
      logger.warn({ orderId: id, err: (err as Error).message }, 'late payment not settled yet; will retry');
    } finally {
      // an open order's payment waits for the order to land or expire
      if (status !== 'built') await alertStuck(id);
    }
  }
  return { found, moved };
}

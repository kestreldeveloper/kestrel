import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { decodeFunctionData, erc20Abi, type Hex, keccak256, parseAbi, toHex } from 'viem';
import { type DbOrTx, getDb } from '../../db/client';
import {
  auditLog,
  builtOps,
  cards,
  ledgerEntries,
  type OrderStatus,
  orders,
  providerEvents,
  receipts,
  refunds,
} from '../../db/schema';
import { AppError } from '../../lib/errors';
import type { CheckoutOrder } from '../checkout/service';
import { emitCardStatus, emitOrderTransition } from '../webhooks/events';
import { addHints, claimsForOrder, hintBudget, liveHints, setHintState } from './payments';
import { provenRefund, type RefundEvidence, RefundRefused } from './refund';
import { type Actor, assertTransition, TERMINAL, type TransitionProof } from './states';

export type OrderRow = typeof orders.$inferSelect;
export type BuiltOpRow = typeof builtOps.$inferSelect;
export type CardRow = typeof cards.$inferSelect;

/** The row changed under us (another worker moved it first). Not the same as an illegal move. */
export class StaleOrder extends Error {
  constructor(
    public readonly orderId: string,
    public readonly expected: OrderStatus,
    public readonly actual: OrderStatus,
  ) {
    super(`Order ${orderId} is ${actual}, expected ${expected}`);
    this.name = 'StaleOrder';
  }
}

const ORDER_ID = /^ord_[0-9a-f]{32}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const lower = (s: string) => s.toLowerCase();

export const isUniqueViolation = (e: unknown): boolean => {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code === '23505' || err?.cause?.code === '23505';
};

const depositoryAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);

/**
 * Reads the depository, fee recipient and fee from the exact calls the buyer signs and checks them against the order.
 * USDG: approve + depositErc20 + USDG fee transfer. ETH: depositNative with value + plain ETH fee transfer. With no
 * Kestrel fee (kestrelFeeMicros 0) the fee call is absent.
 */
export function payeesFromCalls(order: CheckoutOrder): {
  depository: `0x${string}`;
  feeRecipient: `0x${string}`;
  feeAmount: bigint;
} {
  const bad = (why = 'Unexpected checkout batch.') => new AppError('VALIDATION', why);
  const amountIn = BigInt(order.amountIn);
  const wantFee = BigInt(order.kestrelFeeMicros);
  // a payment with no Kestrel fee (the issue payment of a two-step card, or a top-up fully covered by a fee already
  // paid) has no fee call at all; its op still names the fee Safe it was built against
  const noFee = wantFee === 0n;
  const feeSafeOf = () => {
    if (!order.feeSafe || !/^0x[0-9a-fA-F]{40}$/.test(order.feeSafe)) throw bad();
    return lower(order.feeSafe) as `0x${string}`;
  };
  if (order.payWith === 'ETH') {
    const [deposit, fee] = order.calls;
    if (!deposit || order.calls.length !== (noFee ? 1 : 2)) throw bad();
    const d = decodeFunctionData({ abi: depositoryAbi, data: deposit.data as Hex });
    if (d.functionName !== 'depositNative' || lower(d.args[0]) !== lower(order.buyer)) throw bad();
    if (BigInt(deposit.value) !== amountIn) throw bad('Checkout batch does not match the order.');
    if (!fee) {
      if (amountIn !== BigInt(order.total)) throw bad('Checkout fee does not match the order.');
      return { depository: lower(deposit.to) as `0x${string}`, feeRecipient: feeSafeOf(), feeAmount: 0n };
    }
    if (fee.data !== '0x' || BigInt(fee.value) <= 0n) throw bad();
    if (amountIn + BigInt(fee.value) !== BigInt(order.total))
      throw bad('Checkout fee does not match the order.');
    return {
      depository: lower(deposit.to) as `0x${string}`,
      feeRecipient: lower(fee.to) as `0x${string}`,
      feeAmount: BigInt(fee.value),
    };
  }
  const [approve, deposit, fee] = order.calls;
  if (!approve || !deposit || order.calls.length !== (noFee ? 2 : 3)) throw bad();
  const a = decodeFunctionData({ abi: erc20Abi, data: approve.data as Hex });
  if (a.functionName !== 'approve') throw bad();
  const [spender, approved] = a.args as readonly [`0x${string}`, bigint];
  if (lower(spender) !== lower(deposit.to) || approved !== amountIn)
    throw bad('Checkout batch does not match the order.');
  if (!fee) {
    if (amountIn !== BigInt(order.total)) throw bad('Checkout fee does not match the order.');
    return { depository: lower(deposit.to) as `0x${string}`, feeRecipient: feeSafeOf(), feeAmount: 0n };
  }
  const f = decodeFunctionData({ abi: erc20Abi, data: fee.data as Hex });
  if (f.functionName !== 'transfer') throw bad();
  const [feeTo, feeAmount] = f.args as readonly [`0x${string}`, bigint];
  if (feeAmount !== wantFee) throw bad('Checkout fee does not match the order.');
  return {
    depository: lower(deposit.to) as `0x${string}`,
    feeRecipient: lower(feeTo) as `0x${string}`,
    feeAmount,
  };
}

async function audit(
  db: DbOrTx,
  row: {
    orderId: string | null;
    actor: Actor;
    action: string;
    from?: OrderStatus | null;
    to?: OrderStatus | null;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  await db.insert(auditLog).values({
    orderId: row.orderId,
    actor: row.actor,
    action: row.action,
    fromStatus: row.from ?? null,
    toStatus: row.to ?? null,
    detail: row.detail ?? {},
  });
}

/**
 * Stores a built checkout order and its built operation. Idempotent: the same order with the same batch hash returns
 * the stored row; a second, different batch while one is open is refused (one open payment per order, enforced by
 * the partial unique index `built_ops_one_open_per_order`).
 */
export async function recordBuiltOrder(order: CheckoutOrder, db: DbOrTx = getDb()): Promise<OrderRow> {
  if (!ORDER_ID.test(order.orderId)) throw new AppError('VALIDATION', 'Bad order id.');
  if (order.status !== 'built') throw new AppError('VALIDATION', 'Only a built order can be recorded.');
  const payees = payeesFromCalls(order);
  try {
    return await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(orders)
        .values({
          id: order.orderId,
          status: 'built',
          payerAddress: lower(order.buyer),
          productId: order.productId,
          amountMicros: BigInt(order.amountMicros),
          providerFeeMicros: BigInt(order.providerFeeMicros),
          relayFeeMicros: BigInt(order.relayFeeMicros),
          kestrelFeeMicros: BigInt(order.kestrelFeeMicros),
          payWith: order.payWith,
          amountIn: BigInt(order.amountIn),
          total: BigInt(order.total),
          ethUsdPrice8: order.ethUsdPrice8 ? BigInt(order.ethUsdPrice8) : null,
          totalMicros: BigInt(order.totalMicros),
          maxTotalMicros: BigInt(order.maxTotalMicros),
          originChain: 4663,
          originAsset: order.payWith,
          relayRequestId: lower(order.relayRequestId),
          providerInvoiceId: order.invoiceId,
          invoiceExpiresAt: new Date(order.invoiceExpiresAt),
          lockedUntil: new Date(order.lockedUntil),
          recipientEmailHash: order.recipientEmailHash,
          clientSource: order.clientSource || null,
          leg: order.leg ?? 'card',
          parentOrderId: order.leg === 'topup' ? (order.parentOrderId ?? null) : null,
          topupRequired: order.topupRequired === true,
          createdAt: new Date(order.createdAt),
        })
        .onConflictDoNothing({ target: orders.id })
        .returning();
      const row = inserted[0];
      if (!row) {
        const [open] = await tx
          .select()
          .from(builtOps)
          .where(and(eq(builtOps.orderId, order.orderId), eq(builtOps.open, true)));
        const [existing] = await tx.select().from(orders).where(eq(orders.id, order.orderId));
        if (existing && open && open.hash === order.batchHash) return existing;
        throw new AppError('CONFLICT', 'This order already has a payment.');
      }
      await tx.insert(builtOps).values({
        orderId: order.orderId,
        hash: order.batchHash,
        relayRequestId: lower(order.relayRequestId),
        payWith: order.payWith,
        amountIn: BigInt(order.amountIn),
        depository: payees.depository,
        feeRecipient: payees.feeRecipient,
        feeAmount: payees.feeAmount,
        calls: order.calls,
      });
      await audit(tx, {
        orderId: order.orderId,
        actor: 'api',
        action: 'built',
        to: 'built',
        detail: { batchHash: order.batchHash, relayRequestId: lower(order.relayRequestId) },
      });
      return row;
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError('CONFLICT', 'This order already has a payment.');
    throw e;
  }
}

/** One row of a bulk batch, as the batch builder recorded it (USDG only; the payment is the batch's). */
export type BatchOrderInput = {
  orderId: string;
  batchId: string;
  payer: string;
  productId: string;
  amountMicros: bigint;
  providerFeeMicros: bigint;
  relayFeeMicros: bigint;
  kestrelFeeMicros: bigint;
  amountIn: bigint;
  maxTotalMicros: bigint;
  relayRequestId: string;
  invoiceId: string;
  invoiceExpiresAt: Date;
  lockedUntil: Date;
  recipientEmailHash: string;
  /** The batch hash of the whole payment (every row's built op points at it). */
  batchHash: Hex;
  /** This row's depositErc20 call inside the batch. */
  deposit: { to: `0x${string}`; data: Hex; value: string };
  feeSafe: string;
  /** Two-step card Provider: the row's card is issued at 0 and topped up by its own second payment. */
  topupRequired?: boolean;
  createdAt: Date;
};

/** A row's own built-op hash: unique per row, derived from the batch hash. */
export const batchRowOpHash = (batchHash: string, orderId: string): Hex =>
  keccak256(toHex(`kestrel.batch-row.v1:${batchHash.toLowerCase()}:${orderId}`));

/**
 * Inside the batch builder's transaction: one order (kind batch, linked to the batch) and its built op per row. The
 * op holds the row's deposit call and its share of the fee; the transaction hash lives on the batch (one transaction
 * pays every row), so these ops never carry one.
 */
export async function insertBatchOrder(tx: DbOrTx, o: BatchOrderInput): Promise<void> {
  if (!ORDER_ID.test(o.orderId)) throw new AppError('VALIDATION', 'Bad order id.');
  await tx.insert(orders).values({
    id: o.orderId,
    // the org link (orders.org_id and org_orders) is made by linkOrgOrder in the same transaction
    kind: 'batch',
    batchId: o.batchId,
    status: 'built',
    payerAddress: lower(o.payer),
    productId: o.productId,
    amountMicros: o.amountMicros,
    providerFeeMicros: o.providerFeeMicros,
    relayFeeMicros: o.relayFeeMicros,
    kestrelFeeMicros: o.kestrelFeeMicros,
    payWith: 'USDG',
    amountIn: o.amountIn,
    total: o.amountIn + o.kestrelFeeMicros,
    totalMicros: o.amountIn + o.kestrelFeeMicros,
    maxTotalMicros: o.maxTotalMicros,
    originChain: 4663,
    originAsset: 'USDG',
    relayRequestId: lower(o.relayRequestId),
    providerInvoiceId: o.invoiceId,
    invoiceExpiresAt: o.invoiceExpiresAt,
    lockedUntil: o.lockedUntil,
    recipientEmailHash: o.recipientEmailHash,
    topupRequired: o.topupRequired === true,
    createdAt: o.createdAt,
  });
  await tx.insert(builtOps).values({
    orderId: o.orderId,
    hash: batchRowOpHash(o.batchHash, o.orderId),
    relayRequestId: lower(o.relayRequestId),
    payWith: 'USDG',
    amountIn: o.amountIn,
    depository: lower(o.deposit.to),
    feeRecipient: lower(o.feeSafe),
    feeAmount: o.kestrelFeeMicros,
    calls: [o.deposit],
  });
  await audit(tx, {
    orderId: o.orderId,
    actor: 'api',
    action: 'built',
    to: 'built',
    detail: { batchId: o.batchId, batchHash: o.batchHash, relayRequestId: lower(o.relayRequestId) },
  });
}

export async function listBatchOrders(batchId: string, db: DbOrTx = getDb()): Promise<OrderRow[]> {
  return db
    .select()
    .from(orders)
    .where(eq(orders.batchId, batchId))
    .orderBy(asc(orders.createdAt), asc(orders.id));
}

/** After a batch order moved or its card changed: the batch rolls up (never throws; the sweep repeats it). */
async function rollupAfter(batchId: string | null | undefined): Promise<void> {
  if (!batchId) return;
  try {
    const { rollupBatch } = await import('../batches/rollup');
    await rollupBatch(batchId);
  } catch (err) {
    const { logger } = await import('../../lib/logger');
    logger.warn({ batchId, err: (err as Error).message }, 'batch rollup deferred to the sweep');
  }
}

export async function getOrder(orderId: string, db: DbOrTx = getDb()): Promise<OrderRow | null> {
  if (!ORDER_ID.test(orderId)) return null;
  const [row] = await db.select().from(orders).where(eq(orders.id, orderId));
  return row ?? null;
}

export async function getOpenBuiltOp(orderId: string, db: DbOrTx = getDb()): Promise<BuiltOpRow | null> {
  const [row] = await db
    .select()
    .from(builtOps)
    .where(and(eq(builtOps.orderId, orderId), eq(builtOps.open, true)));
  return row ?? null;
}

export async function getOrderByInvoice(invoiceId: string, db: DbOrTx = getDb()): Promise<OrderRow | null> {
  const [row] = await db.select().from(orders).where(eq(orders.providerInvoiceId, invoiceId));
  return row ?? null;
}

export async function listByStatus(statuses: OrderStatus[], db: DbOrTx = getDb()): Promise<OrderRow[]> {
  return db.select().from(orders).where(inArray(orders.status, statuses)).orderBy(asc(orders.createdAt));
}

/** Card orders still `issued` although one of their top-ups is fulfilled (the sweep's catch-up for a crash). */
export async function listIssuedWithCreditedTopup(db: DbOrTx = getDb()): Promise<{ id: string }[]> {
  return db
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.status, 'issued'),
        sql`exists (select 1 from orders t where t.parent_order_id = ${orders.id} and t.leg = 'topup' and t.status = 'fulfilled')`,
      ),
    )
    .orderBy(asc(orders.createdAt));
}

const STAMP: Partial<Record<OrderStatus, keyof OrderRow>> = {
  landed: 'landedAt',
  bridged: 'bridgedAt',
  paid: 'paidAt',
  fulfilled: 'fulfilledAt',
  issued: 'issuedAt',
};

export type TransitionOpts = {
  actor: Actor;
  reason?: string;
  detail?: Record<string, unknown>;
  /** Extra columns to set in the same update. */
  patch?: Partial<Pick<OrderRow, 'txHash' | 'userOpHash' | 'issueAttempts'>>;
  /** Runs inside the same transaction after the status moved (ledger rows, cards). */
  also?: (tx: DbOrTx, row: OrderRow) => Promise<void>;
  /** Evidence some moves need (a matched Relay refund). */
  proof?: TransitionProof;
  /** Move only this exact version of the row: any move or reason change since it was read makes it a StaleOrder. */
  version?: number;
};

/**
 * Moves an order from `from` to `to`. Illegal moves throw IllegalTransition before any I/O; a row that is no longer
 * in `from` throws StaleOrder (optimistic check on status, version bumped on every move). Writes one audit row.
 */
export async function transition(
  orderId: string,
  from: OrderStatus,
  to: OrderStatus,
  opts: TransitionOpts,
  db: DbOrTx = getDb(),
): Promise<OrderRow> {
  assertTransition(from, to, opts.actor, opts.proof);
  const moved = await db.transaction(async (tx) => {
    const now = new Date();
    const set: Record<string, unknown> = {
      ...opts.patch,
      status: to,
      version: sql`${orders.version} + 1`,
      updatedAt: now,
    };
    const stamp = STAMP[to];
    if (stamp) set[stamp] = now;
    if (to === 'review') {
      set.reviewReason = opts.reason ?? 'unspecified';
      set.supportId = `sup_${orderId.slice(4, 16)}`;
    }
    // The owner putting an order back to paid gives the worker a fresh issue budget (same idem key = order id), so it
    // does not bounce straight back to review on the spent counter.
    if (to === 'paid' && from === 'review') set.issueAttempts = opts.patch?.issueAttempts ?? 0;
    const [row] = await tx
      .update(orders)
      .set(set)
      .where(
        and(
          eq(orders.id, orderId),
          eq(orders.status, from),
          opts.version === undefined ? undefined : eq(orders.version, opts.version),
        ),
      )
      .returning();
    if (!row) {
      const [current] = await tx.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId));
      if (!current) throw new AppError('NOT_FOUND', 'Order not found.');
      throw new StaleOrder(orderId, from, current.status);
    }
    if (TERMINAL.has(to))
      await tx
        .update(builtOps)
        .set({ open: false })
        .where(and(eq(builtOps.orderId, orderId), eq(builtOps.open, true)));
    await audit(tx, {
      orderId,
      actor: opts.actor,
      action: 'transition',
      from,
      to,
      detail: { ...(opts.reason ? { reason: opts.reason } : {}), ...opts.detail },
    });
    if (opts.also) await opts.also(tx, row);
    return row;
  });
  // committed: order.paid / order.review webhooks for org orders (never throws)
  await emitOrderTransition(moved);
  await rollupAfter(moved.batchId);
  return moved;
}

/**
 * Gives an order in review a new reason, on the exact row read (else StaleOrder). `updatedAt` stays: the reconcile
 * counts how long the order has waited for a person from it.
 */
export async function changeReviewReason(
  order: OrderRow,
  reason: string,
  detail: Record<string, unknown> = {},
  db: DbOrTx = getDb(),
  actor: Actor = 'worker',
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(orders)
      .set({ reviewReason: reason, version: sql`${orders.version} + 1` })
      .where(and(eq(orders.id, order.id), eq(orders.status, 'review'), eq(orders.version, order.version)))
      .returning({ id: orders.id });
    if (!row) throw new StaleOrder(order.id, 'review', (await getOrder(order.id, tx))?.status ?? 'review');
    await audit(tx, {
      orderId: order.id,
      actor,
      action: 'review_reason',
      detail: { reason, was: order.reviewReason, ...detail },
    });
  });
}

/**
 * Records transaction hashes reported for a built order: what POST /v1/checkout/:id/submitted calls. They are hints
 * only (security review r1b-money-02): bounded per order, rate limited, never exclusive. The worker reads them first
 * and searches the chain for the order's deposit id itself, so a wrong or junk hash posted by anyone cannot hold the
 * order, block a later hash, or change what the order is credited with. One or two hashes per post (a batch, or the
 * deposit and the fee sent one by one); `stored` is true only when every reported hash is kept (false when not
 * waiting, over the budget, or dropped by the caps). Audit MON-L3: the network that asked for the quote (the order's
 * client source) has its own budget and reserved slots, so other sources can neither use up its budget nor evict it.
 * An expired order takes a hash too, again one it already had: the payment may have been mined since (late.ts).
 */
export async function submitTx(
  orderId: string,
  txHashes: string | string[],
  opts: { userOpHash?: string; source?: string } = {},
  db: DbOrTx = getDb(),
): Promise<{ orderId: string; txHashes: string[]; duplicate: boolean; stored: boolean }> {
  const hashes = (Array.isArray(txHashes) ? txHashes : [txHashes]).map((h) => {
    if (typeof h !== 'string' || !TX_HASH.test(h)) throw new AppError('VALIDATION', 'Bad transaction hash.');
    return lower(h);
  });
  if (hashes.length === 0 || hashes.length > 2 || new Set(hashes).size !== hashes.length)
    throw new AppError(
      'VALIDATION',
      'Send the payment transaction hash: one for a batch, or the deposit and fee hashes.',
    );
  if (opts.userOpHash !== undefined && !TX_HASH.test(opts.userOpHash))
    throw new AppError('VALIDATION', 'Bad user operation hash.');
  const order = await getOrder(orderId, db);
  if (!order) throw new AppError('NOT_FOUND', 'Order not found.');
  if (order.batchId)
    throw new AppError(
      'CONFLICT',
      'This card is one row of a bulk batch. Report the payment on the batch, not on the card.',
    );
  // MON-L3: a duplicate is a hash this same source already reported (another source's copy can be pushed out)
  const source = opts.source ?? '';
  const before = new Set(
    (await liveHints({ orderId }, db)).filter((h) => h.source === source).map((h) => h.txHash),
  );
  const duplicate = hashes.every((h) => before.has(h));
  // the network that asked for the quote has reserved hint slots and its own budget: no other source can block it
  const own = order.clientSource || null;
  const late = order.status === 'expired';
  if (
    (duplicate && !late) ||
    (order.status !== 'built' && !late) ||
    !(await hintBudget(`order:${orderId}`, source, !!own && own === source))
  )
    return { orderId, txHashes: hashes, duplicate, stored: false };
  const kept = new Set(await addHints({ orderId }, hashes, { ...opts, own }, db));
  // `stored` only when every reported hash is kept (never for one dropped on the way in)
  const stored = hashes.every((h) => kept.has(h));
  // a hash given up as never mined is read again
  if (late)
    await setHintState(
      { orderId },
      hashes.filter((h) => !before.has(h)),
      'new',
      db,
    );
  await audit(db, { orderId, actor: 'api', action: 'submitted', detail: { txHashes: hashes, stored } });
  return { orderId, txHashes: hashes, duplicate, stored };
}

export async function setTxState(
  opId: bigint,
  state: BuiltOpRow['txState'],
  reason: string | null,
  db: DbOrTx = getDb(),
): Promise<void> {
  await db.update(builtOps).set({ txState: state, txReason: reason }).where(eq(builtOps.id, opId));
}

/** Claims one Provider issue call (at most `max` per order, all with idem key = order id). Null when spent. */
export async function claimIssueAttempt(
  orderId: string,
  max: number,
  db: DbOrTx = getDb(),
): Promise<number | null> {
  const [row] = await db
    .update(orders)
    .set({ issueAttempts: sql`${orders.issueAttempts} + 1`, updatedAt: new Date() })
    .where(and(eq(orders.id, orderId), eq(orders.status, 'paid'), sql`${orders.issueAttempts} < ${max}`))
    .returning({ attempts: orders.issueAttempts });
  return row ? row.attempts : null;
}

/** Gives back a claimed attempt whose call never left this process (ProviderError outcome `not_sent`). */
export async function releaseIssueAttempt(orderId: string, db: DbOrTx = getDb()): Promise<void> {
  await db
    .update(orders)
    .set({ issueAttempts: sql`${orders.issueAttempts} - 1` })
    .where(and(eq(orders.id, orderId), eq(orders.status, 'paid'), sql`${orders.issueAttempts} > 0`));
}

/** Double-entry pair in USD micros: `debitAccount` up, `creditAccount` down, same ref. Re-posting is a no-op. */
export async function postLedger(
  db: DbOrTx,
  e: {
    ref: string;
    orderId: string;
    orgId?: string | null;
    debitAccount: string;
    creditAccount: string;
    usdMicros: bigint;
    /** In the asset's own unit (USDG micros or wei). */
    assetAmt: bigint;
    asset: 'USDG' | 'ETH';
    chain?: number;
  },
): Promise<void> {
  const base = {
    entryRef: e.ref,
    orderId: e.orderId,
    orgId: e.orgId ?? null,
    assetAmt: e.assetAmt,
    asset: e.asset,
    chain: e.chain ?? 4663,
  };
  await db
    .insert(ledgerEntries)
    .values([
      { ...base, account: e.debitAccount, debit: e.usdMicros, credit: 0n },
      { ...base, account: e.creditAccount, debit: 0n, credit: e.usdMicros },
    ])
    .onConflictDoNothing();
}

/**
 * Hook for the contracts lane: stores one `CheckoutReceipt(orderHash, relayRequestId, amountIn, fee)` event seen on
 * Robinhood Chain, linked to the order with the same Relay request id. Idempotent on (tx hash, log index).
 */
export async function recordCheckoutReceipt(
  r: {
    orderHash: string;
    relayRequestId: string;
    amountIn: bigint;
    fee: bigint;
    txHash: string;
    logIndex: number;
    block: bigint;
  },
  db: DbOrTx = getDb(),
): Promise<{ stored: boolean; orderId: string | null }> {
  const [order] = await db
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.relayRequestId, lower(r.relayRequestId)));
  const rows = await db
    .insert(receipts)
    .values({
      orderHash: lower(r.orderHash),
      orderId: order?.id ?? null,
      relayRequestId: lower(r.relayRequestId),
      amountIn: r.amountIn,
      fee: r.fee,
      txHash: lower(r.txHash),
      logIndex: r.logIndex,
      block: r.block,
    })
    .onConflictDoNothing()
    .returning({ h: receipts.orderHash });
  return { stored: rows.length > 0, orderId: order?.id ?? null };
}

export async function insertCard(
  db: DbOrTx,
  c: { orderId: string; providerCardId: string; productId: string; amountMicros: bigint },
): Promise<void> {
  await db.insert(cards).values(c).onConflictDoNothing();
}

export async function getCardByProviderId(
  providerCardId: string,
  db: DbOrTx = getDb(),
): Promise<CardRow | null> {
  const [row] = await db.select().from(cards).where(eq(cards.providerCardId, providerCardId));
  return row ?? null;
}

export async function updateCardStatus(
  providerCardId: string,
  status: CardRow['status'],
  last4: string | null,
  db: DbOrTx = getDb(),
): Promise<void> {
  const now = new Date();
  const [before] = await db
    .select({ status: cards.status })
    .from(cards)
    .where(eq(cards.providerCardId, providerCardId));
  const [after] = await db
    .update(cards)
    .set({
      status,
      ...(last4 && /^\d{4}$/.test(last4) ? { last4 } : {}),
      ...(status === 'delivered' ? { deliveredAt: now } : {}),
      updatedAt: now,
    })
    .where(eq(cards.providerCardId, providerCardId))
    .returning({ id: cards.id, orderId: cards.orderId, status: cards.status });
  // card.delivered / card.activated / card.failed webhooks when the status changed (never throws)
  if (after && before?.status !== after.status) {
    await emitCardStatus(after);
    const [o] = await db.select({ batchId: orders.batchId }).from(orders).where(eq(orders.id, after.orderId));
    await rollupAfter(o?.batchId);
  }
}

/** Stores a sanitized Provider event once (the event id is the key). True when it was new. */
export async function storeProviderEvent(
  e: {
    eventId: string;
    type: string;
    cardId: string | null;
    invoiceId: string | null;
    hash: string;
    at: number;
    orderId: string | null;
  },
  db: DbOrTx = getDb(),
): Promise<boolean> {
  const rows = await db
    .insert(providerEvents)
    .values({
      id: e.eventId,
      event: e.type,
      providerCardId: e.cardId,
      providerInvoiceId: e.invoiceId,
      payloadHash: e.hash,
      orderId: e.orderId,
      receivedAt: new Date(e.at),
    })
    .onConflictDoNothing()
    .returning({ id: providerEvents.id });
  return rows.length > 0;
}

export async function markEventProcessed(eventId: string, db: DbOrTx = getDb()): Promise<void> {
  await db.update(providerEvents).set({ processedAt: new Date() }).where(eq(providerEvents.id, eventId));
}

/**
 * Owner script only: records a USDG refund the owner already sent (by tx hash) and closes the review. Writes nothing
 * on chain. Refused (security review r1b-money-03) unless this order's deposit is claimed on chain and the Provider
 * invoice is not paid; the amount (USD micros = USDG micros) must be the deposit only, or the full amount paid when the
 * fee is claimed too. `evidence` is read here when not given (owner.ts refundEvidence). The refund transaction itself is
 * read on chain (owner.ts provenOwnerRefundTx): exactly one USDG Transfer from the fee Safe to the payer for exactly
 * the amount, mined after the deposit, and not a claimed payment.
 */
export async function recordOwnerRefund(
  orderId: string,
  r: { txHash: string; amount: bigint; reason: string; evidence?: RefundEvidence },
  db: DbOrTx = getDb(),
): Promise<OrderRow> {
  if (!TX_HASH.test(r.txHash)) throw new AppError('VALIDATION', 'Bad refund transaction hash.');
  const order = await getOrder(orderId, db);
  if (!order) throw new AppError('NOT_FOUND', 'Order not found.');
  if (order.status !== 'review') throw new AppError('CONFLICT', `Order is ${order.status}, not review.`);
  const evidence = r.evidence ?? (await (await import('./owner')).refundEvidence(orderId));
  let proven: { deposit: bigint; max: bigint };
  try {
    proven = provenRefund(order, evidence);
  } catch (e) {
    if (e instanceof RefundRefused) throw new AppError('CONFLICT', `${e.message}. Nothing changed.`);
    throw e;
  }
  // Refunds are paid in USDG on Robinhood Chain (spec section 11), so they are compared in USD micros.
  if (r.amount !== proven.max && r.amount !== proven.deposit)
    throw new AppError(
      'VALIDATION',
      proven.max === proven.deposit
        ? 'Refund amount must equal the deposit (no fee is proven on chain for this order).'
        : 'Refund amount must equal the full amount paid or the deposit only.',
    );
  // the refund itself, read on chain: USDG from the fee Safe to the payer, exact amount, after the deposit, not a
  // claimed payment (owner.ts provenOwnerRefundTx)
  const onChain = await (await import('./owner')).provenOwnerRefundTx(order, r.txHash, r.amount, db);
  return transition(
    orderId,
    'review',
    'refunded',
    {
      actor: 'owner',
      reason: r.reason,
      detail: {
        refundTx: lower(r.txHash),
        amount: r.amount.toString(),
        block: onChain.blockNumber.toString(),
        logIndex: onChain.logIndex,
      },
      also: async (tx) => {
        await tx.insert(refunds).values({
          orderId,
          asset: 'USDG',
          amount: r.amount,
          toAddress: order.payerAddress,
          txHash: lower(r.txHash),
          source: 'owner',
          reason: r.reason,
        });
        await postLedger(tx, {
          ref: `refund:${orderId}`,
          orderId,
          orgId: order.orgId,
          debitAccount: 'buyer',
          creditAccount: 'refunds_paid',
          usdMicros: r.amount,
          assetAmt: r.amount,
          asset: 'USDG',
        });
      },
    },
    db,
  );
}

/** Ledger refs already posted for an order (deposit:, fee:, bridge:, refund:, relay-refund:). */
export async function ledgerRefs(orderId: string, db: DbOrTx = getDb()): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ ref: ledgerEntries.entryRef })
    .from(ledgerEntries)
    .where(eq(ledgerEntries.orderId, orderId));
  return new Set(rows.map((r) => r.ref.split(':')[0] ?? ''));
}

/** An ETH refund can arrive net of Relay's gas: at most this far below the deposit, and never above it. */
const ETH_REFUND_MAX_GAS_BPS = 100n;
export const ethRefundInRange = (wei: bigint, deposit: bigint): boolean =>
  wei <= deposit && wei * 10_000n >= deposit * (10_000n - ETH_REFUND_MAX_GAS_BPS);

/** A Relay refund matched on chain (relay-refund.ts builds it; nothing else should). */
export type RelayRefundMatch = {
  orderId: string;
  /** The order status the match was made against (the move starts from here). */
  from: OrderStatus;
  txHash: string;
  /** The Relay address the refund came from. */
  sender: string;
  /** In the pay unit: USDG micros equal to the order's deposit, or wei (owner exit only, see `owner`). */
  amount: bigint;
  /** Set for an ETH refund, which only the owner exit records (relay-refund.ts settleEthRelayRefund). */
  owner?: { reason: string };
  logIndex: number;
  blockNumber: bigint;
};

/**
 * Records a matched Relay refund and closes the order as refunded (landed, bridged or review). Recorded once: the
 * refunds table is unique on the order and on the transaction hash, so a second match (or the same transfer claimed
 * for another order) is refused. Posts buyer <- relay_in_flight (or provider_invoice when the bridge was posted).
 */
export async function recordRelayRefund(m: RelayRefundMatch, db: DbOrTx = getDb()): Promise<OrderRow> {
  if (!TX_HASH.test(m.txHash)) throw new AppError('VALIDATION', 'Bad refund transaction hash.');
  const order = await getOrder(m.orderId, db);
  if (!order) throw new AppError('NOT_FOUND', 'Order not found.');
  if (order.payWith !== 'USDG' && !m.owner)
    throw new AppError('VALIDATION', 'Only USDG Relay refunds are matched without the owner.');
  if (order.payWith === 'USDG' ? m.amount !== order.amountIn : !ethRefundInRange(m.amount, order.amountIn))
    throw new AppError('VALIDATION', 'Refund is not the exact deposit.');
  const refs = await ledgerRefs(m.orderId, db);
  if (!refs.has('deposit'))
    throw new AppError('CONFLICT', 'No landed deposit is on the ledger for this order.');
  if (!(await claimsForOrder(m.orderId, db)).some((c) => c.kind === 'deposit'))
    throw new AppError('CONFLICT', 'No deposit of this order is claimed on chain.');
  try {
    return await transition(
      m.orderId,
      m.from,
      'refunded',
      {
        actor: m.owner ? 'owner' : 'worker',
        reason: m.owner?.reason ?? 'relay_refund_matched',
        proof: { relayRefund: true },
        detail: {
          refundTx: lower(m.txHash),
          sender: lower(m.sender),
          amount: m.amount.toString(),
          ...(m.amount === order.amountIn ? {} : { deposit: order.amountIn.toString() }),
          logIndex: m.logIndex,
          block: m.blockNumber.toString(),
        },
        also: async (tx) => {
          await tx.insert(refunds).values({
            orderId: m.orderId,
            asset: order.payWith,
            amount: m.amount,
            toAddress: order.payerAddress,
            txHash: lower(m.txHash),
            source: 'relay',
            reason: 'Relay refunded the deposit',
          });
          await postLedger(tx, {
            ref: `relay-refund:${m.orderId}`,
            orderId: m.orderId,
            orgId: order.orgId,
            debitAccount: 'buyer',
            creditAccount: refs.has('bridge') ? 'provider_invoice' : 'relay_in_flight',
            usdMicros: order.totalMicros - order.kestrelFeeMicros,
            assetAmt: m.amount,
            asset: order.payWith,
          });
        },
      },
      db,
    );
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError('CONFLICT', 'This refund is already recorded.');
    throw e;
  }
}

/**
 * Owner script only ("Provider delivered late"): moves a review order back to `paid` (fresh issue budget, the worker
 * issues with the same idem key) or, when the Provider shows the card delivered, straight to `fulfilled` (a two-step
 * card: `issued`, it still waits for its face value). A top-up payment only goes back to `paid`, and only when the
 * Provider shows it credited. The caller (owner.ts) reads the Provider first; this re-checks the order and the ledger and writes the audit row.
 */
export async function recordOwnerDelivered(
  orderId: string,
  d: {
    to: 'paid' | 'fulfilled' | 'issued';
    reason: string;
    invoiceState: string;
    /** Top-up payment: the Provider's top-up state. */
    topupState?: string | null;
    providerCardId: string | null;
    cardStatus: string | null;
    last4: string | null;
  },
  db: DbOrTx = getDb(),
): Promise<OrderRow> {
  if (!d.reason.trim()) throw new AppError('VALIDATION', 'Give a reason.');
  const order = await getOrder(orderId, db);
  if (!order) throw new AppError('NOT_FOUND', 'Order not found.');
  if (order.status !== 'review') throw new AppError('CONFLICT', `Order is ${order.status}, not review.`);
  if (d.invoiceState !== 'paid')
    throw new AppError('CONFLICT', 'The Provider does not show this invoice as paid.');
  if (order.leg === 'topup' && (d.to !== 'paid' || d.topupState !== 'credited'))
    throw new AppError('CONFLICT', 'The Provider does not show this top-up as credited to the card.');
  if (order.topupRequired && d.to === 'fulfilled')
    throw new AppError('CONFLICT', 'This card still waits for its top-up payment: it goes to issued.');
  if (!order.topupRequired && d.to === 'issued')
    throw new AppError('CONFLICT', 'This card has one payment only: it never waits for a top-up.');
  if (
    d.to !== 'paid' &&
    (!d.providerCardId || (d.cardStatus !== 'delivered' && d.cardStatus !== 'activated'))
  )
    throw new AppError('CONFLICT', 'The Provider does not show the card as delivered.');
  const refs = await ledgerRefs(orderId, db);
  if (!refs.has('deposit'))
    throw new AppError(
      'CONFLICT',
      'No landed payment of ours is on record for this order. Do not mark it delivered.',
    );
  if (!(await claimsForOrder(orderId, db)).some((c) => c.kind === 'deposit'))
    throw new AppError(
      'CONFLICT',
      'No deposit of this order is claimed on chain. If the buyer paid, attach the payment first (--attach-payment).',
    );
  if (refs.has('refund') || refs.has('relay-refund'))
    throw new AppError('CONFLICT', 'A refund is already on the ledger for this order.');
  const depositUsd = order.totalMicros - order.kestrelFeeMicros;
  return transition(
    orderId,
    'review',
    d.to,
    {
      actor: 'owner',
      reason: d.reason,
      patch: { issueAttempts: 0 },
      detail: {
        exit: 'provider_delivered_late',
        invoiceState: d.invoiceState,
        ...(d.topupState ? { topupState: d.topupState } : {}),
        providerCardId: d.providerCardId,
        cardStatus: d.cardStatus,
      },
      also: async (tx) => {
        // the order may have gone to review before the bridge was posted (Relay stuck, then the Provider was paid)
        if (!refs.has('bridge'))
          await postLedger(tx, {
            ref: `bridge:${orderId}`,
            orderId,
            orgId: order.orgId,
            debitAccount: 'provider_invoice',
            creditAccount: 'relay_in_flight',
            usdMicros: depositUsd,
            assetAmt: order.amountIn,
            asset: order.payWith,
          });
        if (d.to !== 'paid' && d.providerCardId) {
          await insertCard(tx, {
            orderId,
            providerCardId: d.providerCardId,
            productId: order.productId,
            amountMicros: order.amountMicros,
          });
          await updateCardStatus(d.providerCardId, d.cardStatus as CardRow['status'], d.last4, tx);
        }
      },
    },
    db,
  );
}

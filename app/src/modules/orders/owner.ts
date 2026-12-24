import { eq } from 'drizzle-orm';
import { erc20Abi, type Hex, parseEventLogs } from 'viem';
import { type DbOrTx, getDb } from '../../db/client';
import { cards, paymentClaims } from '../../db/schema';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { countPaidCard } from '../fraud/velocity';
import { orderInvoiceState, ProviderError } from '../provider';
import { lateExpect, lateReview, orderDeps, orderExpect, orderSettings, recordPayment } from './advance';
import { matchPayment, type Sent } from './attribution';
import { readLoose } from './landed';
import { LATE_REASON } from './late';
import { claimsForOrder, claimsOnTxs, heldByOther } from './payments';
import type { RefundEvidence } from './refund';
import {
  changeReviewReason,
  getOpenBuiltOp,
  getOrder,
  ledgerRefs,
  listBatchOrders,
  type OrderRow,
  recordOwnerDelivered,
  transition,
} from './repository';

// Owner exit "Provider delivered late" (review -> paid | fulfilled). Reads the Provider first and moves the order only
// on its answers: the invoice must be paid; a card the Provider shows delivered (or activated) closes the order as
// fulfilled; a pending card, or no card id yet, puts it back to paid with a fresh issue budget, and the worker issues
// with the same idem key (the order id), which returns the card the Provider already made. A two-step card (its face
// value is a second payment) goes to issued, not fulfilled: nothing is loaded on it yet. A top-up payment has no card of
// its own: it goes back to paid only when the Provider shows it credited, and the worker closes it and its card order.

export type DeliveredResult = { order: OrderRow; invoiceState: string; cardStatus: string | null };

export async function markDelivered(
  orderId: string,
  opts: { reason: string; providerCardId?: string },
): Promise<DeliveredResult> {
  if (!opts.reason.trim()) throw new AppError('VALIDATION', 'Give a reason.');
  const order = await getOrder(orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Order not found.');
  if (order.status !== 'review') throw new AppError('CONFLICT', `Order is ${order.status}, not review.`);
  const provider = orderDeps.provider();
  const read = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      const why = e instanceof ProviderError ? `${e.reason}${e.code ? ` ${e.code}` : ''}` : 'unreachable';
      throw new AppError('UPSTREAM_UNAVAILABLE', `Could not read the Provider (${why}). Nothing changed.`);
    }
  };
  let topupState: string | null = null;
  if (order.leg === 'topup') {
    if (opts.providerCardId)
      throw new AppError('VALIDATION', 'A top-up payment has no card of its own: leave the card id out.');
    topupState = await read(async () => {
      if (!provider.topupState) throw new ProviderError('not_sent', 'validation', 'NO_TOPUP_SUPPORT');
      return provider.topupState(order.providerInvoiceId);
    });
    if (topupState !== 'credited')
      throw new AppError(
        'CONFLICT',
        `The Provider shows the top-up as ${topupState}, not credited to the card. Nothing changed.`,
      );
  }
  const invoiceState =
    topupState === 'credited' ? 'paid' : await read(() => orderInvoiceState(provider, order));
  if (invoiceState !== 'paid')
    throw new AppError(
      'CONFLICT',
      `The Provider shows the invoice as ${invoiceState}, not paid. Nothing changed.`,
    );
  const [stored] = await getDb().select().from(cards).where(eq(cards.orderId, orderId));
  if (stored && opts.providerCardId && stored.providerCardId !== opts.providerCardId)
    throw new AppError('CONFLICT', 'That card id is not the card on record for this order. Nothing changed.');
  const cardId = opts.providerCardId ?? stored?.providerCardId ?? null;
  let cardStatus: string | null = null;
  let last4: string | null = null;
  if (cardId) {
    const s = await read(() => provider.status(cardId));
    cardStatus = s.status;
    last4 = s.last4;
    if (s.status === 'cancelled' || s.status === 'failed')
      throw new AppError('CONFLICT', `The Provider shows the card as ${s.status}. Nothing changed.`);
  }
  const delivered = cardStatus === 'delivered' || cardStatus === 'activated';
  const to = delivered ? (order.topupRequired ? 'issued' : 'fulfilled') : 'paid';
  const row = await recordOwnerDelivered(orderId, {
    to,
    reason: opts.reason,
    invoiceState,
    topupState,
    providerCardId: cardId,
    cardStatus,
    last4,
  });
  return { order: row, invoiceState, cardStatus };
}

/**
 * The proof a refund or an owner exit rests on (security review r1b-money-03): the deposit and fee logs this order
 * claimed on chain, the Provider invoice state (null when unreadable) and whether a refund is already recorded.
 */
export async function refundEvidence(orderId: string): Promise<RefundEvidence> {
  const order = await getOrder(orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Order not found.');
  const claims = await claimsForOrder(orderId);
  const deposit = claims.find((c) => c.kind === 'deposit');
  let fee = claims.find((c) => c.kind === 'fee');
  if (!fee && order.batchId && deposit) {
    const { claimsForBatch } = await import('./payments');
    fee = (await claimsForBatch(order.batchId)).find((c) => c.kind === 'fee');
  }
  let invoiceState: string | null = null;
  try {
    invoiceState = await orderInvoiceState(orderDeps.provider(), order);
  } catch {
    invoiceState = null;
  }
  const refs = await ledgerRefs(orderId);
  // MON-L2: the Relay route must be final before an owner refund ('unknown' when Relay cannot be read)
  let relayState = 'unknown';
  try {
    relayState = await orderDeps.relayStatus(order.relayRequestId);
  } catch {
    relayState = 'unknown';
  }
  return {
    depositTx: deposit?.txHash ?? null,
    feeTx: fee?.txHash ?? null,
    invoiceState,
    refunded: refs.has('refund') || refs.has('relay-refund'),
    relayState,
  };
}

/**
 * The owner's refund transaction, read on chain before recordOwnerRefund records it (fork run 2026-12-21: the hash was
 * recorded as typed). Refunds are paid in USDG from the fee Safe (refund.ts, spec section 11), so the transaction must
 * be a successful one on this chain whose logs hold exactly one USDG Transfer from the fee Safe to the order's payer
 * for exactly `amount`, mined after the order's claimed deposit, and it must not be a transaction any order claimed as
 * a payment (payment_claims). A second recording of the same hash is refused by the refunds table's unique index.
 * Throws AppError (nothing changed) on any miss; reads only.
 */
export async function provenOwnerRefundTx(
  order: OrderRow,
  txHash: string,
  amount: bigint,
  db: DbOrTx = getDb(),
): Promise<{ blockNumber: bigint; logIndex: number }> {
  const refuse = (why: string): never => {
    throw new AppError('CONFLICT', `Refund transaction refused: ${why}. Nothing changed.`);
  };
  const hash = txHash.toLowerCase();
  const feeSafe = (orderSettings.feeSafe() ?? '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(feeSafe))
    refuse('FEE_SAFE_ADDRESS is not set, so the sender cannot be checked');
  const claimed = await db
    .select({ orderId: paymentClaims.orderId })
    .from(paymentClaims)
    .where(eq(paymentClaims.txHash, hash));
  if (claimed.length) refuse('it is a payment on record (payment_claims), not a refund');
  const deposits = (await claimsForOrder(order.id, db)).filter((c) => c.kind === 'deposit');
  if (!deposits.length) refuse('no deposit of this order is claimed on chain');
  let depositBlock = 0n; // bigint: Math.max does not apply
  for (const c of deposits) if (c.block > depositBlock) depositBlock = c.block;
  let receipt: Awaited<ReturnType<ReturnType<typeof orderDeps.receipts>['getTransactionReceipt']>>;
  try {
    receipt = await orderDeps.receipts().getTransactionReceipt({ hash: hash as Hex });
  } catch {
    return refuse('it could not be read on this chain (wrong hash, another chain, or not mined yet)');
  }
  if (receipt.status !== 'success') refuse('it reverted on chain');
  if (receipt.blockNumber <= depositBlock)
    refuse(`it was mined in block ${receipt.blockNumber}, not after the deposit (block ${depositBlock})`);
  const usdg = orderSettings.usdg().toLowerCase();
  const payer = order.payerAddress.toLowerCase();
  const hits = parseEventLogs({
    abi: erc20Abi,
    eventName: 'Transfer',
    logs: receipt.logs.filter((l) => l.address.toLowerCase() === usdg),
    strict: true,
  }).filter(
    (t) =>
      t.args.from.toLowerCase() === feeSafe && t.args.to.toLowerCase() === payer && t.args.value === amount,
  );
  if (hits.length === 0)
    refuse(`it holds no USDG transfer of exactly ${amount} micros from the fee Safe to the buyer`);
  if (hits.length > 1) refuse('it holds more than one matching USDG transfer');
  return { blockNumber: receipt.blockNumber, logIndex: hits[0]?.logIndex ?? -1 };
}

/**
 * Owner exit "attach payment": the buyer really paid but the order never saw it (a hash nobody reported in time, an
 * order sent to review before the search found it). Reads the given transactions, runs the SAME matcher the worker
 * runs, claims the logs and moves the order to landed (from review or built); the worker then bridges and issues as
 * usual. Refused unless the transactions carry this order's own deposit and fee, unclaimed by any other order.
 * An expired order goes to review instead (paid_after_expiry), and so do the other expired rows of its bulk payment.
 * A review order whose late payment was found without its fee gets the fee added and stays in review.
 */
export async function attachPayment(
  orderId: string,
  a: { txHashes: string[]; reason: string },
): Promise<OrderRow> {
  if (!a.reason.trim()) throw new AppError('VALIDATION', 'Give a reason.');
  const hashes = [...new Set(a.txHashes.map((h) => h.toLowerCase()))];
  if (!hashes.length || hashes.length > 4 || hashes.some((h) => !/^0x[0-9a-f]{64}$/.test(h)))
    throw new AppError('VALIDATION', 'Give the payment transaction hash (or the deposit and fee hashes).');
  const order = await getOrder(orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Order not found.');
  const late = order.status === 'expired';
  if (order.batchId && !late)
    throw new AppError('CONFLICT', 'Attach a bulk payment on its batch, not on one row.');
  if (order.status !== 'review' && order.status !== 'built' && !late)
    throw new AppError(
      'CONFLICT',
      `Order is ${order.status}: only a built, review or expired order can get a payment attached.`,
    );
  const claimed = await claimsForOrder(orderId);
  const refs = await ledgerRefs(orderId);
  // a late payment taken in with its deposit alone: the only thing left to attach is its fee
  const feeOnly =
    order.status === 'review' &&
    order.reviewReason === LATE_REASON &&
    !order.batchId &&
    order.kestrelFeeMicros > 0n &&
    refs.has('deposit') &&
    !refs.has('fee');
  if (claimed.some((c) => c.kind === 'deposit') && !feeOnly)
    throw new AppError('CONFLICT', 'This order already has a landed payment on record.');
  if (refs.size && !feeOnly)
    throw new AppError('CONFLICT', 'This order already has ledger postings. Nothing changed.');
  if (feeOnly) for (const c of claimed) if (!hashes.includes(c.txHash)) hashes.push(c.txHash);
  // the open payment, or the newest closed one (the same expectation the worker builds, contract path included: MON-L1)
  const open = order.batchId ? null : await getOpenBuiltOp(orderId);
  const openX = open && orderExpect(order, open);
  const pay = open ? openX && { op: open, x: openX } : await lateExpect(order);
  if (!pay) throw new AppError('CONFLICT', 'No payment with a readable deposit id was built for this order.');
  const { op, x } = pay;
  const reader = orderDeps.receipts();
  const sent: Sent[] = [];
  for (const h of hashes) {
    const s = await readLoose(reader, h as Hex);
    if (!s)
      throw new AppError(
        'CONFLICT',
        `Transaction ${h} is not on chain (or the RPC cannot see it). Nothing changed.`,
      );
    sent.push({ hash: h as Hex, tx: s.tx, receipt: s.receipt });
  }
  const held = await claimsOnTxs(x.chainId, hashes);
  const m = matchPayment(sent, x, (tx, i) =>
    heldByOther(held.get(`${tx.toLowerCase()}:${i}`), { orderId, batchId: order.batchId }),
  );
  // an expired order takes its deposit without the fee too, as the worker does: it can only be refunded from there
  const claims = m.ok || late ? m.claims : undefined;
  if (!claims)
    throw new AppError(
      'CONFLICT',
      `These transactions do not pay this order (${m.ok ? '' : m.reason}). Nothing changed.`,
    );
  const payment = { claims, path: m.ok ? m.path : ('batch' as const), source: 'owner' as const };
  if (late) {
    // the Provider invoice is over: review, for a refund, never a card (every expired row of a bulk payment at once)
    const detail = { exit: 'attach_payment', note: a.reason };
    const row = await lateReview(order, op, payment, detail);
    if (!row)
      throw new AppError(
        'CONFLICT',
        'The payment is of this order, but it cannot move now: a log is claimed elsewhere, or another load of the same card is open. The worker tries again until that load has ended.',
      );
    for (const o of order.batchId ? await listBatchOrders(order.batchId) : []) {
      if (o.status !== 'expired') continue;
      const p = await lateExpect(o);
      if (p) await lateReview(o, p.op, payment, detail);
    }
    return row;
  }
  if (!m.ok) throw new AppError('CONFLICT', 'Nothing changed.');
  if (feeOnly) {
    await getDb().transaction(async (tx) => {
      await recordPayment(tx, order, op, payment);
      const more = { exit: 'attach_payment', note: a.reason, txHashes: m.txHashes };
      await changeReviewReason(order, LATE_REASON, more, tx, 'owner');
    });
    return (await getOrder(orderId)) as OrderRow;
  }
  const landed = await transition(orderId, order.status, 'landed', {
    actor: 'owner',
    reason: a.reason,
    patch: { txHash: m.claims.find((c) => c.kind === 'deposit')?.txHash as string },
    proof: { attachedPayment: true },
    detail: { exit: 'attach_payment', txHashes: m.txHashes, block: m.block.toString(), source: 'owner' },
    also: (tx) => recordPayment(tx, order, op, payment),
  });
  // r3-money-01: the paid card counts on the buyer's wallet window. The owner already decided, so a wallet past its
  // limit is only logged here, and the landed step sees this answer (owner_over) and does not send it back to review.
  await countPaidCard({
    orderId,
    buyer: order.payerAddress,
    micros: order.amountMicros,
    orgId: order.orgId,
    owner: true,
  })
    .then((r) => {
      if (r === 'over_limit') logger.warn({ orderId }, 'attached payment is past the wallet limit');
    })
    .catch(() => undefined); // the landed step counts it then
  return landed;
}

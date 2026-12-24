import { and, desc, eq, inArray } from 'drizzle-orm';
import { decodeFunctionData, type Hex } from 'viem';
import { config } from '../../config';
import { type DbOrTx, getDb } from '../../db/client';
import { batches, builtOps, type OrderStatus, orders } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { runInLane } from '../../lib/upstream';
import { publicClient } from '../../lib/viem';
import { hashOrder, orderIdBytes32 } from '../checkout/contract';
import { depositoryAbi } from '../checkout/guard';
import { countPaidCard, type PaymentCount, paymentCounted } from '../fraud/velocity';
import { type CardProvider, getProvider, orderInvoiceState, ProviderError } from '../provider';
import { type RelayRequestState, relayRequestStatus } from '../relay/client';
import { type LogReader, poolLogReader, recentLogs } from '../relay/logs';
import {
  type ClaimSpec,
  depositEvents,
  ERC20_DEPOSIT_TOPIC,
  type ExpectRow,
  feeTransferTopics,
  type MatchResult,
  matchPayment,
  NATIVE_DEPOSIT_TOPIC,
  type PaymentExpect,
  type Sent,
} from './attribution';
import { type ReceiptReader, readLoose } from './landed';
import {
  heldPayment,
  holdPayment,
  LATE_REASON,
  lateLagBlocks,
  lateSettings,
  markTold,
  releasePayment,
  wasTold,
} from './late';
import {
  ClaimConflict,
  claimsOnTxs,
  heldByOther,
  hintSettings,
  insertClaims,
  liveHints,
  setHintState,
  type Target,
} from './payments';
import { matchRelayRefund } from './relay-refund';
import {
  type BuiltOpRow,
  changeReviewReason,
  claimIssueAttempt,
  getOpenBuiltOp,
  getOrder,
  insertCard,
  isUniqueViolation,
  ledgerRefs,
  listBatchOrders,
  listByStatus,
  type OrderRow,
  postLedger,
  recordRelayRefund,
  releaseIssueAttempt,
  StaleOrder,
  transition,
} from './repository';
import { RECHECKED_REVIEWS } from './states';

// settlement-svc for one order (spec sections 3 and 6): built -> landed -> bridged -> paid -> fulfilled, with
// expired before landing and review for every paid-but-not-delivered case ("Do not pay again"; owner script exits).

/** Injectable settings (the lead may move these into config.ts; see the hand-back). */
export const orderSettings = {
  usdg: () => config.USDG_ADDRESS,
  allowedDepositories: () => config.RELAY_ALLOWED_TARGETS,
  /** KestrelCheckout; empty: no order can land on the contract path. */
  checkout: () => config.CHECKOUT_ADDRESS,
  /** The fee Safe: Kestrel fees go to it, and owner refunds (refund-review.ts) are paid from it. */
  feeSafe: () => config.FEE_SAFE_ADDRESS,
  /** Robinhood Chain; a local fork (31337) carries 4663 state. */
  chainId: () => config.CHAIN_ID,
  /** A landed route or an unpaid invoice older than this goes to review (spec: 30 minutes). */
  stuckSec: 1800,
  /** Payment search (r1b-money-02): window in blocks and the wait after the order is built. */
  scanBlocks: () => config.PAYMENT_SCAN_BLOCKS,
  scanGraceSec: () => config.PAYMENT_SCAN_GRACE_SEC,
  /** r2-money-02: an unpaid order whose invoice-state read gets no Provider permit expires this long after its invoice. */
  expiryNoReadGraceSec: () => config.PROVIDER_EXPIRY_NO_READ_GRACE_SEC,
  /** r3-money-03: blocks per second at most, to size the final search over an order's whole life. */
  blocksPerSecMax: () => config.CHAIN_BLOCKS_PER_SEC_MAX,
  /** Provider issue calls per order with the same idem key: the first and one retry. */
  maxIssueAttempts: 2,
  /** Orders in review the worker reads again per run (recheckReviews). */
  recheckPerRun: 3,
  sweepEveryMs: 10_000,
  eventsEveryMs: 5_000,
  topupsEveryMs: 15_000,
  lockMs: 60_000,
};

export const orderDeps: {
  provider: () => CardProvider;
  receipts: () => ReceiptReader;
  /** eth_getLogs for the payment search. */
  logs: () => LogReader;
  relayStatus: (requestId: string) => Promise<RelayRequestState>;
  now: () => number;
  alert: typeof sendAlert;
} = {
  provider: () => getProvider(),
  receipts: () => publicClient,
  logs: () => poolLogReader,
  relayStatus: relayRequestStatus,
  now: () => Date.now(),
  alert: sendAlert,
};
// hints are stamped with the worker's clock, so their age and the order's age are measured alike
hintSettings.now = () => orderDeps.now();

export type ReviewReason =
  | 'landed_after_expiry'
  | typeof LATE_REASON
  | 'paid_without_landed_payment'
  | 'deposit_without_fee'
  | 'submitted_tx_missing_after_expiry'
  | 'relay_refund'
  | 'relay_failure'
  | 'relay_stuck'
  | 'invoice_failed_after_bridge'
  | 'invoice_expired_after_bridge'
  | 'invoice_unpaid_after_bridge'
  | 'invoice_unreadable_after_bridge'
  | 'provider_rejected_issue'
  | 'provider_issue_failed'
  | 'wallet_limit_at_payment'
  | 'topup_not_credited';

async function toReview(order: OrderRow, reason: ReviewReason, detail: Record<string, unknown> = {}) {
  const row = await transition(order.id, order.status, 'review', { actor: 'worker', reason, detail });
  await alertReview(order, reason, row.supportId);
  return row;
}

/** One key per order and reason: the once-an-hour marker (lib/alerts.ts) must not swallow a new reason. */
const alertReview = (
  order: OrderRow,
  reason: ReviewReason,
  supportId: string | null,
  more: Record<string, unknown> = {},
) =>
  orderDeps.alert(`order-review:${order.id}:${reason}`, 'critical', 'Order needs review: do not pay again.', {
    orderId: order.id,
    supportId,
    reason,
    relayRequestId: order.relayRequestId,
    ...more,
  });

/** What the alert of a late payment says when only its deposit was found: a refund of it leaves the fee out. */
const noFeeNote = (o: OrderRow) => ({
  feeFound: false,
  feeNote: `The deposit was found without its Kestrel fee, so a refund covers the deposit only.${o.batchId ? '' : ' If the buyer sent the fee, attach it before you refund: refund-review.ts --attach-payment <order id> --tx <fee hash> --reason "<text>".'}`,
});

/** The alert of a payment that came after its order expired: `row` is the order in review. */
export async function alertLate(row: OrderRow) {
  const noFee = row.kestrelFeeMicros > 0n && !(await ledgerRefs(row.id)).has('fee');
  return alertReview(row, LATE_REASON, row.supportId, {
    txHash: row.txHash,
    ...(noFee ? noFeeNote(row) : {}),
  });
}

/** USD micros of the Relay deposit (for ETH, priced at the order's Chainlink price). */
const depositUsd = (o: OrderRow) => o.totalMicros - o.kestrelFeeMicros;

/**
 * The KestrelCheckout order rebuilt from the stored row (what the service signed off and the buyer's call carries):
 * the deposit id comes from the stored depositErc20 call, deadline = the price lock in seconds. Null if unreadable.
 */
export function contractOrderHash(
  order: OrderRow,
  op: BuiltOpRow,
): { orderHash: Hex; depositId: Hex } | null {
  const deposit = (op.calls as { data: Hex }[])[1];
  if (!deposit) return null;
  try {
    const d = decodeFunctionData({ abi: depositoryAbi, data: deposit.data });
    if (d.functionName !== 'depositErc20') return null;
    const depositId = (d.args as readonly [string, string, bigint, Hex])[3].toLowerCase() as Hex;
    const orderHash = hashOrder({
      orderId: orderIdBytes32(order.id),
      relayRequestId: depositId,
      payer: order.payerAddress,
      depository: op.depository,
      depositAmount: op.amountIn,
      feeAmount: op.feeAmount,
      feeSafe: op.feeRecipient,
      deadline: BigInt(Math.floor(order.lockedUntil.getTime() / 1000)),
    });
    return { orderHash, depositId };
  } catch {
    return null;
  }
}

const ageSec = (since: Date | null) => (since ? (orderDeps.now() - since.getTime()) / 1000 : 0);

/** Ledger rows when a payment lands: the deposit into Relay and the Kestrel fee (when claimed), both from the buyer. */
async function postLanded(tx: DbOrTx, order: OrderRow, op: BuiltOpRow, withFee: boolean): Promise<void> {
  await postLedger(tx, {
    ref: `deposit:${order.id}`,
    orderId: order.id,
    orgId: order.orgId,
    debitAccount: 'relay_in_flight',
    creditAccount: 'buyer',
    usdMicros: depositUsd(order),
    assetAmt: order.amountIn,
    asset: order.payWith,
  });
  if (withFee && op.feeAmount > 0n)
    await postLedger(tx, {
      ref: `fee:${order.id}`,
      orderId: order.id,
      orgId: order.orgId,
      debitAccount: 'fee_safe',
      creditAccount: 'buyer',
      usdMicros: order.kestrelFeeMicros,
      assetAmt: op.feeAmount,
      asset: order.payWith,
    });
}

/** The order's Relay deposit id: the id its stored depositErc20 / depositNative call carries (null if unreadable). */
export function depositIdOf(op: Pick<BuiltOpRow, 'calls'>): string | null {
  for (const c of op.calls as { data: Hex }[]) {
    try {
      const d = decodeFunctionData({ abi: depositoryAbi, data: c.data });
      if (d.functionName === 'depositErc20')
        return (d.args as readonly [string, string, bigint, Hex])[3].toLowerCase();
      if (d.functionName === 'depositNative') return (d.args as readonly [string, Hex])[1].toLowerCase();
    } catch {
      // not a depository call: keep looking
    }
  }
  return null;
}

type Found = {
  match: MatchResult | null;
  /** Transaction hashes that came from hints (the rest came from the worker's own search). */
  fromHints: Set<string>;
  /** Live hints whose transaction is not on chain yet. */
  pendingHints: number;
  scanError: boolean;
  /** `late` only: one of those transactions could not be read in full. */
  unread?: boolean;
};

/**
 * Looks for the payment: reported hints first, then (past the grace time) the worker's own eth_getLogs search for the
 * deposit ids over a small recent window. Hints never decide anything: they only add places to look.
 * `late` (an expired order): the transactions late.ts found, read first; its search covers the deposits, so only a USDG
 * fee sent on its own is searched for here, around the block of its deposit.
 */
async function findPayment(
  target: Target,
  x: PaymentExpect,
  o: { createdAt: Date; legacy: (string | null)[]; blocks?: number; own?: string | null; late?: string[] },
): Promise<Found> {
  const reader = orderDeps.receipts();
  // MON-L3: the buyer's own source (who asked for the order or batch) is read first
  const hints = await liveHints(target, undefined, o.own);
  const hashes = [
    ...new Set([
      ...(o.late ?? []),
      ...hints.map((h) => h.txHash),
      ...o.legacy.filter((h): h is string => !!h),
    ]),
  ]
    .map((h) => h.toLowerCase())
    .slice(0, 10);
  const read = await Promise.all(hashes.map((h) => readLoose(reader, h as Hex)));
  const sent: Sent[] = [];
  const dead: string[] = [];
  const ours: string[] = [];
  let pendingHints = 0;
  const ids = new Set(x.rows.map((r) => r.depositId.toLowerCase()));
  hashes.forEach((h, i) => {
    const s = read[i];
    const hint = hints.find((r) => r.txHash === h);
    if (!s) {
      if (hint && ageSec(hint.createdAt) > hintSettings.deadSec()) dead.push(h);
      else pendingHints += 1;
      return;
    }
    sent.push({ hash: h as Hex, tx: s.tx, receipt: s.receipt });
    const mine =
      (!!s.tx && eqAddr(s.tx.from, x.payer)) ||
      depositEvents(s.receipt.logs, x.allowedDepositories).some((e) => ids.has(e.id));
    if (hint && mine && hint.state !== 'ours') ours.push(h);
  });
  await setHintState(target, dead, 'dead');
  await setHintState(target, ours, 'ours');
  const fromHints = new Set(sent.map((s) => s.hash.toLowerCase()));

  const judge = async (): Promise<MatchResult> => {
    const held = await claimsOnTxs(
      x.chainId,
      sent.map((s) => s.hash),
    );
    const me = { orderId: target.orderId ?? null, batchId: target.batchId ?? null };
    return matchPayment(sent, x, (tx, i) => heldByOther(held.get(`${tx.toLowerCase()}:${i}`), me));
  };
  let match = sent.length ? await judge() : null;
  let scanError = false;
  const paid = o.late && match && !match.ok ? match.claims : undefined;
  if (!match?.ok && (o.late ? !!paid : ageSec(o.createdAt) >= orderSettings.scanGraceSec())) {
    try {
      const logs = orderDeps.logs();
      const now = orderDeps.now();
      const found = new Set<string>(paid?.map((c) => c.txHash));
      const blocks = o.blocks ?? orderSettings.scanBlocks();
      const deposits = paid
        ? []
        : await recentLogs(
            logs,
            { address: [...x.allowedDepositories], topics: [[ERC20_DEPOSIT_TOPIC, NATIVE_DEPOSIT_TOPIC]] },
            blocks,
            now,
          );
      for (const e of depositEvents(deposits, x.allowedDepositories))
        if (ids.has(e.id) && eqAddr(e.from, x.payer)) found.add(e.txHash);
      // a USDG fee sent on its own (the wallet ran the calls one by one): Transfer(payer -> fee Safe) is indexed
      if (x.asset === 'USDG' && x.fee.amount > 0n && found.size) {
        const q = { address: x.usdg, topics: feeTransferTopics(x.payer, x.fee.to) };
        const fees = paid
          ? await logs.getLogs({ ...q, ...(await aroundBlocks(logs, paid)) })
          : await recentLogs(logs, q, blocks, now);
        for (const l of fees.slice(-20)) found.add(l.transactionHash.toLowerCase());
      }
      const fresh = [...found].filter((h) => !fromHints.has(h)).slice(0, 20);
      const more = await Promise.all(fresh.map((h) => readLoose(reader, h as Hex)));
      fresh.forEach((h, i) => {
        const s = more[i];
        if (s) sent.push({ hash: h as Hex, tx: s.tx, receipt: s.receipt });
      });
      if (fresh.length) match = await judge();
    } catch (e) {
      scanError = true;
      logger.warn({ err: (e as Error).message, target }, 'payment search failed; will retry');
    }
  }
  const unread = hashes.some((h, i) => o.late?.includes(h) && !read[i]?.tx);
  return { match, fromHints, pendingHints, scanError, unread };
}

/** Where the fee of a late deposit is searched: from the usual window before it to one search range after it. */
async function aroundBlocks(logs: LogReader, claims: ClaimSpec[]) {
  const oldest = claims.map((c) => c.block).sort((a, b) => (a < b ? -1 : 1))[0] ?? 0n;
  const before = BigInt(orderSettings.scanBlocks());
  let toBlock = newestBlock(claims) + BigInt(lateSettings.chunkBlocks);
  const head = await logs.getBlockNumber();
  if (toBlock > head) toBlock = head;
  return { fromBlock: oldest > before ? oldest - before : 0n, toBlock };
}

function newestBlock(claims: ClaimSpec[]): bigint {
  let block = 0n; // bigint: Math.max does not apply
  for (const c of claims) if (c.block > block) block = c.block;
  return block;
}

const eqAddr = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Review r3-money-01: counts a landed payment on the order's BUYER wallet (the landed match proves the buyer's own
 * funds moved; the transaction's sender is never a key: for smart wallets it is a shared bundler) and drops the order's
 * quote hold. Null when Redis did not answer (retried from the landed step).
 */
async function countPayment(order: OrderRow): Promise<PaymentCount | null> {
  try {
    return await countPaidCard({
      orderId: order.id,
      buyer: order.payerAddress,
      micros: order.amountMicros,
      orgId: order.orgId,
    });
  } catch (e) {
    logger.warn({ err: (e as Error).message, orderId: order.id }, 'paid card not counted yet; will retry');
    return null;
  }
}

/** The order's own deposit and fee transactions among the claims of its payment (a batch: one fee for every row). */
function ownTxs(orderId: string, claims: ClaimSpec[]) {
  const mine = claims.filter((c) => c.orderId === orderId || (c.kind === 'fee' && c.orderId === null));
  return {
    depositTx: mine.find((c) => c.kind === 'deposit')?.txHash ?? (claims[0]?.txHash as string),
    feeTx: mine.find((c) => c.kind === 'fee')?.txHash ?? null,
  };
}

/** Writes a matched payment inside the move's transaction: claims, the display hashes and the ledger. */
export async function recordPayment(
  tx: DbOrTx,
  order: OrderRow,
  op: BuiltOpRow,
  p: { claims: ClaimSpec[]; path: 'batch' | 'contract'; source: 'hint' | 'logs' | 'owner' },
): Promise<void> {
  const { depositTx, feeTx } = ownTxs(order.id, p.claims);
  await insertClaims(tx, p.claims, {
    chainId: orderSettings.chainId(),
    asset: order.payWith,
    source: p.source,
    batchId: order.batchId,
  });
  await tx
    .update(builtOps)
    .set({
      payPath: order.batchId ? 'batch' : p.path,
      txHash: depositTx,
      feeTxHash: feeTx === depositTx ? null : feeTx,
      txState: 'landed',
      txReason: null,
    })
    .where(eq(builtOps.id, op.id));
  await postLanded(tx, order, op, feeTx !== null || op.feeAmount === 0n);
}

const alertClaimConflict = (orderId: string, e: ClaimConflict) =>
  orderDeps.alert(`order-claim-conflict:${orderId}`, 'critical', 'A payment log is already claimed.', {
    orderId,
    txHash: e.txHash,
    logIndex: e.logIndex,
  });

/**
 * Lands the order on a match: claims, ledger and the display hashes, all in the landed transaction. A claim already
 * held by another order or batch rolls it back (alert; the order stays built).
 */
async function land(
  order: OrderRow,
  op: BuiltOpRow,
  m: Extract<MatchResult, { ok: true }>,
  found: Found,
  batchId: string | null,
): Promise<OrderRow | null> {
  const source = m.txHashes.every((h) => found.fromHints.has(h)) ? 'hint' : 'logs';
  const { depositTx, feeTx } = ownTxs(order.id, m.claims);
  try {
    const landed = await transition(order.id, 'built', 'landed', {
      actor: 'worker',
      patch: { txHash: depositTx },
      detail: {
        txHash: depositTx,
        feeTxHash: feeTx,
        block: m.block.toString(),
        path: batchId ? 'batch' : m.path,
        source,
        ...(batchId ? { batchId } : {}),
      },
      also: (tx) => recordPayment(tx, order, op, { claims: m.claims, path: m.path, source }),
    });
    // a top-up payment is the same card's face value: the card was counted when its first payment landed
    const counted = order.leg === 'topup' ? 'counted' : await countPayment(landed);
    if (orderDeps.now() >= order.invoiceExpiresAt.getTime()) return toReview(landed, 'landed_after_expiry');
    // r2-money-01: the wallet window caps what a wallet PAYS; a payment past it is on chain, so it lands, and a
    // person decides (it can only come from the wallet's own owner: a stranger cannot pay from it)
    if (counted === 'over_limit')
      return toReview(landed, 'wallet_limit_at_payment', { buyer: order.payerAddress });
    return landed;
  } catch (e) {
    if (!(e instanceof ClaimConflict)) throw e;
    await alertClaimConflict(order.id, e);
    return null;
  }
}

/** The last look before an order expires unread (r3-money-03): a search over its whole life, and how to land it. */
type FinalSearch = { search: () => Promise<Found>; land: (found: Found) => Promise<OrderRow | null> };

/** Blocks back to just before the order was built (an upper bound: blocks per second at most, plus the usual window). */
const lifeBlocks = (order: OrderRow) =>
  Math.min(
    1_000_000,
    Math.ceil(ageSec(order.createdAt) * orderSettings.blocksPerSecMax()) + orderSettings.scanBlocks(),
  );

/**
 * Nothing matched (yet). Before the invoice expiry: keep looking. After it: wait a short tail while a reported hash is
 * still unmined or the search failed, then decide by the invoice: paid -> review (someone paid it, not through a
 * landed payment of ours: "do not pay again"); otherwise expired. Junk hints never send an order to review.
 * r3-money-03: an order is never expired without either a successful invoice-state read or, when the read cannot be
 * made, the invoice's expiry plus the grace AND a final search over the order's whole life that finds no payment.
 */
async function noPayment(order: OrderRow, found: Found, final: FinalSearch | null): Promise<OrderRow | null> {
  if (orderDeps.now() < order.invoiceExpiresAt.getTime()) return null;
  const pastTail = ageSec(order.invoiceExpiresAt) > orderSettings.stuckSec;
  // never give up on an order while the chain cannot be searched: a payment may be sitting there unseen
  if (found.scanError) return null;
  if (!pastTail && found.pendingHints > 0) return null;
  // our own deposit is on chain but its fee is not (an ETH fee is a plain transfer no log search can find): wait out
  // the tail for the buyer to report it, then hand it to the owner (attach-payment), never expire it
  const depositSeen = (f: Found) => !!f.match && !f.match.ok && f.match.depositsFound === true;
  if (depositSeen(found)) {
    if (!pastTail) return null;
    return toReview(order, 'deposit_without_fee', { reason: found.match?.ok ? null : found.match?.reason });
  }
  // r2-money-02: this read is for an order nobody paid, so it runs in the capped `expiry` lane (with its own floor,
  // r3-money-03), never in `fulfil` (junk orders expiring must not take the Provider calls a paid order needs)
  let state: Awaited<ReturnType<CardProvider['invoiceState']>> | null = null;
  let noPermit = false;
  try {
    state = await runInLane('expiry', () => orderInvoiceState(orderDeps.provider(), order));
  } catch (e) {
    noPermit = e instanceof ProviderError && e.outcome === 'not_sent';
    state = null;
  }
  if (state === 'paid') {
    if (!pastTail) return null;
    return toReview(order, 'paid_without_landed_payment', {
      reason: found.match && !found.match.ok ? found.match.reason : 'nothing_found',
    });
  }
  if (state !== null)
    return transition(order.id, 'built', 'expired', { actor: 'worker', detail: { invoiceState: state } });
  // no read: wait the grace (no permit) or the tail (the Provider failed), then look once more over the whole life
  if (!(noPermit ? ageSec(order.invoiceExpiresAt) > orderSettings.expiryNoReadGraceSec() : pastTail))
    return null;
  if (final) {
    const last = await final.search();
    if (last.match?.ok) return final.land(last);
    if (last.scanError || last.pendingHints > 0) return null;
    if (depositSeen(last))
      return pastTail ? toReview(order, 'deposit_without_fee', { reason: 'final_search' }) : null;
  }
  return transition(order.id, 'built', 'expired', {
    actor: 'worker',
    detail: {
      invoiceState: null,
      read: noPermit ? 'no_permit' : 'failed',
      finalSearch: final ? 'nothing_found' : 'no_deposit_id',
    },
  });
}

/** What pays a bulk batch: every row's deposit and the one summed fee. Null when a stored payment is unreadable. */
async function batchExpect(
  order: OrderRow,
  op: BuiltOpRow,
  payFee: bigint | null,
): Promise<PaymentExpect | null> {
  const siblings = await listBatchOrders(order.batchId as string);
  const ops = await getDb()
    .select()
    .from(builtOps)
    .where(
      inArray(
        builtOps.orderId,
        siblings.map((o) => o.id),
      ),
    );
  const rows: ExpectRow[] = [];
  let fee = 0n;
  for (const o of siblings) {
    // every row's op, open or not: a sibling may already have landed and moved on
    const rowOp = o.id === order.id ? op : ops.find((x) => x.orderId === o.id);
    const id = rowOp ? depositIdOf(rowOp) : null;
    if (!rowOp || !id) return null;
    rows.push({ orderId: o.id, depositId: id, depository: rowOp.depository, amount: rowOp.amountIn });
    fee += rowOp.feeAmount;
  }
  if (payFee !== null && fee !== payFee) return null;
  return {
    chainId: orderSettings.chainId(),
    payer: order.payerAddress,
    asset: 'USDG',
    usdg: orderSettings.usdg(),
    rows,
    fee: { amount: fee, to: op.feeRecipient },
    allowedDepositories: orderSettings.allowedDepositories(),
  };
}

/**
 * built, one row of a bulk batch: the batch's ONE payment covers every row, so the matcher runs on the whole batch
 * (every row's deposit by id, the summed fee) and each row lands on its own once that passes, sharing the claims.
 */
async function stepBuiltBatch(order: OrderRow, op: BuiltOpRow): Promise<OrderRow | null> {
  const batchId = order.batchId as string;
  const [batch] = await getDb()
    .select({
      payTxHash: batches.payTxHash,
      payFeeTxHash: batches.payFeeTxHash,
      payFee: batches.payFee,
      createdBy: batches.createdBy,
    })
    .from(batches)
    .where(eq(batches.id, batchId));
  if (!batch) return null;
  const x = await batchExpect(order, op, batch.payFee);
  if (!x)
    return noPayment(order, { match: null, fromHints: new Set(), pendingHints: 0, scanError: false }, null);
  const where = {
    createdAt: order.createdAt,
    legacy: [batch.payTxHash, batch.payFeeTxHash],
    own: batch.createdBy,
  };
  const found = await findPayment({ batchId }, x, where);
  if (found.match?.ok) return land(order, op, found.match, found, batchId);
  return noPayment(order, found, {
    search: () => findPayment({ batchId }, x, { ...where, blocks: lifeBlocks(order) }),
    land: (f) => (f.match?.ok ? land(order, op, f.match, f, batchId) : Promise.resolve(null)),
  });
}

/** What pays a single order: its own deposit and fee, on any pay path. Null when the stored payment is unreadable. */
export function orderExpect(order: OrderRow, op: BuiltOpRow): PaymentExpect | null {
  const depositId = depositIdOf(op);
  if (!depositId) return null;
  const checkout = orderSettings.checkout();
  const rebuilt = order.payWith === 'USDG' && checkout ? contractOrderHash(order, op) : null;
  return {
    chainId: orderSettings.chainId(),
    payer: order.payerAddress,
    asset: order.payWith,
    usdg: orderSettings.usdg(),
    rows: [{ orderId: order.id, depositId, depository: op.depository, amount: op.amountIn }],
    fee: { amount: op.feeAmount, to: op.feeRecipient },
    contract: rebuilt ? { checkout, orderHash: rebuilt.orderHash } : null,
    allowedDepositories: orderSettings.allowedDepositories(),
  };
}

/** built: find the order's own payment on chain (hints first, then the worker's own search), else expiry. */
async function stepBuilt(order: OrderRow): Promise<OrderRow | null> {
  const op = await getOpenBuiltOp(order.id);
  if (!op) return null;
  if (order.batchId) return stepBuiltBatch(order, op);
  const empty: Found = { match: null, fromHints: new Set(), pendingHints: 0, scanError: false };
  const x = orderExpect(order, op);
  if (!x) return noPayment(order, empty, null);
  const where = { createdAt: order.createdAt, legacy: [op.txHash, op.feeTxHash], own: order.clientSource };
  const found = await findPayment({ orderId: order.id }, x, where);
  if (found.match?.ok) return land(order, op, found.match, found, null);
  if (found.match && !found.match.ok && found.match.reason !== 'no_deposit_event')
    logger.info(
      { orderId: order.id, reason: found.match.reason },
      'reported payment does not match the order',
    );
  return noPayment(order, found, {
    search: () => findPayment({ orderId: order.id }, x, { ...where, blocks: lifeBlocks(order) }),
    land: (f) => (f.match?.ok ? land(order, op, f.match, f, null) : Promise.resolve(null)),
  });
}

/** An expired order's stored payment (its op is closed) and what would pay it; a bulk row: the whole batch's. */
export async function lateExpect(order: OrderRow): Promise<{ op: BuiltOpRow; x: PaymentExpect } | null> {
  const [op] = await getDb()
    .select()
    .from(builtOps)
    .where(eq(builtOps.orderId, order.id))
    .orderBy(desc(builtOps.id))
    .limit(1);
  if (!op) return null;
  let x: PaymentExpect | null;
  if (order.batchId) {
    const [batch] = await getDb()
      .select({ payFee: batches.payFee })
      .from(batches)
      .where(eq(batches.id, order.batchId));
    x = batch ? await batchExpect(order, op, batch.payFee) : null;
  } else x = orderExpect(order, op);
  return x && { op, x };
}

/**
 * Moves an expired order to review on its own payment, matched on chain, with its claims and ledger rows, so the usual
 * refund rules apply (refund.ts, relay-refund.ts). Never further: the Provider invoice is over. One alert per order.
 * Null when it cannot move now: a log is claimed elsewhere, or another load of the same card is open (the database
 * keeps one open load per card). The payment then stays held, and late.ts repeats this until that load has ended.
 */
export async function lateReview(
  order: OrderRow,
  op: BuiltOpRow,
  p: Parameters<typeof recordPayment>[3],
  detail: Record<string, unknown> = {},
): Promise<OrderRow | null> {
  const { depositTx, feeTx } = ownTxs(order.id, p.claims);
  let row: OrderRow;
  try {
    row = await transition(order.id, 'expired', 'review', {
      actor: p.source === 'owner' ? 'owner' : 'worker',
      reason: LATE_REASON,
      proof: { latePayment: true },
      patch: { txHash: depositTx },
      detail: {
        txHash: depositTx,
        feeTxHash: feeTx,
        block: newestBlock(p.claims).toString(),
        path: order.batchId ? 'batch' : p.path,
        source: p.source,
        ...(order.batchId ? { batchId: order.batchId } : {}),
        ...detail,
      },
      also: (tx) => recordPayment(tx, order, op, p),
    });
  } catch (e) {
    if (e instanceof ClaimConflict) {
      await alertClaimConflict(order.id, e);
      return null;
    }
    if (order.leg !== 'topup' || !isUniqueViolation(e)) throw e;
    await holdPayment(
      order.id,
      p.claims.map((c) => c.txHash),
    );
    if (!(await wasTold(order.id))) {
      await alertReview(order, LATE_REASON, order.supportId, {
        txHash: depositTx,
        note: 'Another load of this card is open. This order goes to review when that one has ended.',
        ...(feeTx === null && order.kestrelFeeMicros > 0n ? noFeeNote(order) : {}),
      });
      await markTold(order.id);
    }
    return null;
  }
  if (!(await wasTold(order.id))) await alertLate(row);
  await releasePayment(order.id, await heldPayment(order.id));
  return row;
}

/**
 * expired: only a payment of this order that is on chain moves it (to review). Where to look comes from late.ts and from
 * reported hashes; the matcher decides as for any payment. A deposit whose fee is not found is taken in without the
 * fee once the fee had time to be mined; the owner can attach the fee later (owner.ts attachPayment).
 */
async function stepExpired(order: OrderRow): Promise<OrderRow | null> {
  const target: Target = order.batchId ? { batchId: order.batchId } : { orderId: order.id };
  // eight a run: the ones that turn out not to be its payment make room for the rest
  const late = (await heldPayment(order.id)).slice(0, 8);
  if (!late.length && !(await liveHints(target)).length) return null;
  const pay = await lateExpect(order);
  if (!pay) return null;
  const found = await findPayment(target, pay.x, {
    createdAt: order.createdAt,
    legacy: [],
    own: order.clientSource,
    late,
  });
  const m = found.match;
  if (!m?.claims) {
    // read in full and not this order's payment
    if (late.length && !found.unread) await releasePayment(order.id, late);
    return null;
  }
  // kept first, so a stop at any point from here on is picked up by the next run
  await holdPayment(
    order.id,
    m.claims.map((c) => c.txHash),
  );
  if (!m.ok) {
    if (found.scanError || found.unread) return null;
    if (newestBlock(m.claims) > (await orderDeps.logs().getBlockNumber()) - lateLagBlocks()) return null;
  }
  return lateReview(order, pay.op, {
    claims: m.claims,
    path: m.ok ? m.path : 'batch',
    source: m.claims.every((c) => found.fromHints.has(c.txHash)) && !late.length ? 'hint' : 'logs',
  });
}

/** landed: Relay request status. */
async function stepLanded(order: OrderRow): Promise<OrderRow | null> {
  if (order.leg !== 'topup') {
    const held = await countedOrHeld(order);
    if (held !== false) return held;
  }
  return stepLandedRoute(order);
}

/**
 * r2-money-01 on a landed card payment: null = not known yet (retry), an order row = held for review, false = go on.
 */
async function countedOrHeld(order: OrderRow): Promise<OrderRow | null | false> {
  // r2-money-01: a landing whose paid card was not counted (Redis did not answer, or an owner attach) is counted
  // first; past the wallet limit the order is held for review. r3-money-06: an answer that was given but lost (the
  // reply timed out) is read back from the marker, so `over` still goes to review.
  let marker: Awaited<ReturnType<typeof paymentCounted>>;
  try {
    marker = await paymentCounted(order.id);
  } catch {
    return null;
  }
  if (marker === null) {
    const c = await countPayment(order);
    if (c === null) return null;
    if (c === 'over_limit') return toReview(order, 'wallet_limit_at_payment', { buyer: order.payerAddress });
  } else if (marker === 'over')
    return toReview(order, 'wallet_limit_at_payment', { buyer: order.payerAddress });
  return false;
}

/** landed, counted: the Relay route. */
async function stepLandedRoute(order: OrderRow): Promise<OrderRow | null> {
  const state = await orderDeps.relayStatus(order.relayRequestId);
  if (state === 'success')
    return transition(order.id, 'landed', 'bridged', {
      actor: 'worker',
      also: (tx) =>
        postLedger(tx, {
          ref: `bridge:${order.id}`,
          orderId: order.id,
          orgId: order.orgId,
          debitAccount: 'provider_invoice',
          creditAccount: 'relay_in_flight',
          usdMicros: depositUsd(order),
          assetAmt: order.amountIn,
          asset: order.payWith,
        }),
    });
  // A Relay refund goes to the buyer on chain. Matched (Relay address, exact amount, linked, once): refunded.
  // Anything short of that: a person checks.
  if (state === 'refund') {
    const check = await matchRelayRefund(order);
    if (check.matched) {
      try {
        return await recordRelayRefund(check.match);
      } catch (e) {
        if (e instanceof StaleOrder) throw e;
        // matched but not recordable (already claimed by another order, ledger missing): a person checks
        return toReview(order, 'relay_refund', { match: 'not_recorded', why: (e as Error).message });
      }
    }
    return toReview(order, 'relay_refund', { match: check.reason });
  }
  if (state === 'failure') return toReview(order, 'relay_failure');
  if (ageSec(order.landedAt) > orderSettings.stuckSec)
    return toReview(order, 'relay_stuck', { relayState: state });
  return null;
}

/** The read never left this process and the next one can: our own rate limit or Redis, not a setup or id problem. */
const askAgain = (e: unknown) =>
  e instanceof ProviderError &&
  e.outcome === 'not_sent' &&
  (e.reason === 'rate' || e.reason === 'unavailable') &&
  !e.code;

/**
 * bridged or paid (`since`), and the Provider cannot be read: wait, but past the stuck time a person must look. A read
 * that was never sent says nothing about the order, so it is only tried again (the daily reconcile lists an order stuck
 * so).
 */
async function unreadable(order: OrderRow, e: unknown, since: Date | null): Promise<OrderRow | null> {
  if (ageSec(since) <= orderSettings.stuckSec || askAgain(e)) return null;
  const code = e instanceof ProviderError ? (e.code ?? e.reason) : 'unreachable';
  return toReview(order, 'invoice_unreadable_after_bridge', { code });
}

type BridgedRead = { next: 'paid' | ReviewReason; detail?: Record<string, unknown> };

/**
 * What the Provider's invoice says about an order whose money was bridged: paid, a review reason, or null (wait).
 * Throws when it cannot be read. A top-up payment has its own invoice: only `credited` (the face value is on the card)
 * moves it on; `paid` means the Provider has the money and is crediting it, so it waits, and a person looks past the
 * stuck time.
 */
async function readBridged(order: OrderRow): Promise<BridgedRead | null> {
  const provider = orderDeps.provider();
  const late = ageSec(order.bridgedAt) > orderSettings.stuckSec;
  if (order.leg === 'topup') {
    if (!provider.topupState) throw new ProviderError('not_sent', 'validation', 'NO_TOPUP_SUPPORT');
    const state = await provider.topupState(order.providerInvoiceId);
    if (state === 'credited') return { next: 'paid' };
    if (state === 'failed') return { next: 'invoice_failed_after_bridge' };
    if (state === 'expired') return { next: 'invoice_expired_after_bridge' };
    if (!late) return null;
    // the money was bridged to the Provider, which can credit it any time (its `pending` covers both waiting and
    // crediting): the reason the worker keeps looking at, and no refund is paid on
    return { next: 'topup_not_credited', detail: { topupState: state } };
  }
  const state = await provider.invoiceState(order.providerInvoiceId);
  if (state === 'paid') return { next: 'paid' };
  if (state === 'failed') return { next: 'invoice_failed_after_bridge' };
  if (state === 'expired') return { next: 'invoice_expired_after_bridge' };
  return late ? { next: 'invoice_unpaid_after_bridge' } : null;
}

/** bridged: Provider invoice state. */
async function stepBridged(order: OrderRow): Promise<OrderRow | null> {
  let read: BridgedRead | null;
  try {
    read = await readBridged(order);
  } catch (e) {
    return unreadable(order, e, order.bridgedAt);
  }
  if (!read) return null;
  if (read.next === 'paid') return transition(order.id, 'bridged', 'paid', { actor: 'worker' });
  return toReview(order, read.next, read.detail);
}

/**
 * paid, a top-up payment: the face value is on the card, so the payment is done (no issue call) and its card order
 * moves issued -> fulfilled.
 */
async function stepPaidTopup(order: OrderRow): Promise<OrderRow | null> {
  const done = await transition(order.id, 'paid', 'fulfilled', {
    actor: 'worker',
    detail: { parentOrderId: order.parentOrderId },
  });
  if (order.parentOrderId) await settleCardOrder(order.parentOrderId);
  return done;
}

/** Moves a card order on from `issued` once one of its top-ups is fulfilled (also its sweep step). */
async function settleCardOrder(parentOrderId: string): Promise<void> {
  const parent = await getOrder(parentOrderId);
  if (parent?.status !== 'issued') return;
  try {
    await stepIssued(parent);
  } catch (e) {
    // a racing worker moved it first; the sweep repeats it
    if (!(e instanceof StaleOrder)) throw e;
  }
}

/**
 * issued (a two-step card waiting for its face value): fulfilled once a top-up payment of it is fulfilled. There is no
 * deadline and no attempt cap: with no top-up credited the card order stays `issued` (the card exists at 0) and its
 * payer may build a top-up at any time.
 */
async function stepIssued(order: OrderRow): Promise<OrderRow | null> {
  const [credited] = await getDb()
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.parentOrderId, order.id), eq(orders.leg, 'topup'), eq(orders.status, 'fulfilled')))
    .limit(1);
  if (!credited) return null;
  return transition(order.id, 'issued', 'fulfilled', {
    actor: 'worker',
    proof: { topupCredited: true },
    detail: { topupOrderId: credited.id },
  });
}

/**
 * A Provider that issues on payment (`issueReadsOnly`) could not be read: nothing was asked of it. An answer that was
 * read and refused (invalid_response with a code, such as FUNDED_FROM_BALANCE) is not one of these.
 */
const issueUnread = (provider: CardProvider, e: unknown) =>
  provider.issueReadsOnly === true &&
  e instanceof ProviderError &&
  e.outcome === 'unknown' &&
  !(e.reason === 'invalid_response' && e.code);

/**
 * paid: one issue call with idem key = order id, at most one retry with the same key, never more. A call that asked
 * nothing of the Provider (not sent, or a failed read of one that issues on payment) does not count.
 */
async function stepPaid(order: OrderRow): Promise<OrderRow | null> {
  if (order.leg === 'topup') return stepPaidTopup(order);
  const attempt = await claimIssueAttempt(order.id, orderSettings.maxIssueAttempts);
  if (attempt === null) return toReview(order, 'provider_issue_failed', { attempts: order.issueAttempts });
  const provider = orderDeps.provider();
  try {
    const { cardId } = await provider.issue(order.providerInvoiceId, order.id);
    // two-step card: issued at 0; its face value is the buyer's second payment (checkout/card-topup.ts)
    return transition(order.id, 'paid', order.topupRequired ? 'issued' : 'fulfilled', {
      actor: 'worker',
      detail: { attempt },
      also: (tx) =>
        insertCard(tx, {
          orderId: order.id,
          providerCardId: cardId,
          productId: order.productId,
          amountMicros: order.amountMicros,
        }),
    });
  } catch (e) {
    const outcome = e instanceof ProviderError ? e.outcome : 'unknown';
    const detail = { attempt, outcome, code: e instanceof ProviderError ? (e.code ?? null) : null };
    if (outcome === 'not_sent') {
      // nothing reached the Provider (writes off, rate budget): the attempt does not count
      await releaseIssueAttempt(order.id);
      return null;
    }
    if (issueUnread(provider, e)) {
      await releaseIssueAttempt(order.id);
      return unreadable(order, e, order.paidAt);
    }
    if (outcome === 'rejected') return toReview(order, 'provider_rejected_issue', detail);
    if (attempt >= orderSettings.maxIssueAttempts) return toReview(order, 'provider_issue_failed', detail);
    logger.warn({ orderId: order.id, ...detail }, 'provider issue failed; one retry left with the same key');
    return null;
  }
}

/**
 * review: only an order whose invoice could not be read (`invoice_unreadable_after_bridge`) and a top-up payment that
 * was paid but not credited in time (`topup_not_credited`). One status read, judged like a bridged order: paid (a
 * top-up: credited) goes back to paid, which issues with the order's one idem key, or closes a top-up with no issue
 * call. Any other answer becomes the review reason (one alert), and from then on only a person moves the order: they may
 * be refunding it, which refund.ts refuses while the worker still looks (RECHECKED_REVIEWS). Both writes are optimistic on the row as read, so an owner action at the
 * same moment wins or loses whole. Every other review waits for the owner.
 */
async function stepReview(order: OrderRow): Promise<OrderRow | null> {
  if (!RECHECKED_REVIEWS.has(order.reviewReason)) return null;
  let read: BridgedRead | null;
  try {
    read = await readBridged(order);
  } catch {
    return null;
  }
  if (!read) return null;
  if (read.next === 'paid') {
    const topup = order.leg === 'topup';
    return transition(order.id, 'review', 'paid', {
      actor: 'worker',
      reason: topup ? 'topup_credited_late' : 'invoice_paid_late',
      proof: topup ? { topupCredited: true } : { invoicePaid: true },
      version: order.version,
      detail: topup ? { topupState: 'credited' } : { invoiceState: 'paid' },
    });
  }
  if (read.next === order.reviewReason) return null;
  // the alert first: after the write the worker looks no more, so a crash in between would lose it
  await alertReview(order, read.next, order.supportId);
  await changeReviewReason(order, read.next, read.detail);
  return null;
}

const RECHECK_CURSOR = 'kestrel:review-recheck:last';

/**
 * Looks again at the reviews of stepReview (settlement/jobs.ts, every 5 minutes): at most `recheckPerRun` orders a
 * run, in turn, so orders that stay unreadable never block the others. Each takes one Provider read and at most one
 * issue call, so a run makes at most 6 calls, below the default PROVIDER_FULFIL_RESERVE_PER_MIN (8).
 */
export async function recheckReviews(): Promise<{ checked: number; moved: number }> {
  const redis = getRedis();
  const rows = (await listByStatus(['review']))
    .filter((r) => RECHECKED_REVIEWS.has(r.reviewReason))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const last = (await redis.get(RECHECK_CURSOR)) ?? '';
  const turn = [...rows.filter((r) => r.id > last), ...rows.filter((r) => r.id <= last)].slice(
    0,
    orderSettings.recheckPerRun,
  );
  let moved = 0;
  for (const r of turn) {
    await redis.set(RECHECK_CURSOR, r.id);
    try {
      const status = await advanceOrder(r.id);
      if (status !== null && status !== 'review') moved++;
    } catch (err) {
      logger.warn({ orderId: r.id, err: (err as Error).message }, 'review recheck failed; will retry');
    }
  }
  return { checked: turn.length, moved };
}

const STEPS: Partial<Record<OrderStatus, (o: OrderRow) => Promise<OrderRow | null>>> = {
  built: stepBuilt,
  expired: stepExpired,
  landed: stepLanded,
  bridged: stepBridged,
  paid: stepPaid,
  issued: stepIssued,
  review: stepReview,
};

/**
 * Moves one order as far as it can go now. Safe to call from any process at any time: a Redis lock keeps one runner
 * per order and every move is optimistic. Returns the final status, or null when the order is unknown or locked.
 */
export async function advanceOrder(orderId: string): Promise<OrderStatus | null> {
  const redis = getRedis();
  const lockKey = `kestrel:lock:order:${orderId}`;
  const token = crypto.randomUUID();
  if ((await redis.set(lockKey, token, 'PX', orderSettings.lockMs, 'NX')) !== 'OK') return null;
  try {
    let order = await getOrder(orderId);
    for (let i = 0; order && i < 6; i++) {
      const step = STEPS[order.status];
      if (!step) break;
      let next: OrderRow | null;
      try {
        next = await step(order);
      } catch (e) {
        if (e instanceof StaleOrder) next = await getOrder(orderId);
        else throw e;
      }
      if (!next || (next.status === order.status && next.version === order.version)) break;
      order = next;
    }
    return order?.status ?? null;
  } finally {
    // release only our own lock
    await redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
      1,
      lockKey,
      token,
    );
  }
}

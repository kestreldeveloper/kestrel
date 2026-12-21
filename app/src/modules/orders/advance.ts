import { eq, inArray } from 'drizzle-orm';
import { decodeFunctionData, type Hex } from 'viem';
import { config } from '../../config';
import { type DbOrTx, getDb } from '../../db/client';
import { batches, builtOps, type OrderStatus } from '../../db/schema';
import { sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { publicClient } from '../../lib/viem';
import { hashOrder, orderIdBytes32 } from '../checkout/contract';
import { depositoryAbi } from '../checkout/guard';
import { type CardProvider, getProvider, ProviderError } from '../provider';
import { type RelayRequestState, relayRequestStatus } from '../relay/client';
import {
  checkBatchLanded,
  checkContractLanded,
  checkLanded,
  checkNativeLanded,
  type LandedResult,
  type ReceiptReader,
  readReceipt,
  readSent,
  touchesCheckout,
} from './landed';
import { matchRelayRefund } from './relay-refund';
import {
  type BuiltOpRow,
  claimIssueAttempt,
  getOpenBuiltOp,
  getOrder,
  insertCard,
  listBatchOrders,
  type OrderRow,
  postLedger,
  recordRelayRefund,
  releaseIssueAttempt,
  StaleOrder,
  setTxState,
  transition,
} from './repository';

// settlement-svc for one order (spec sections 3 and 6): built -> landed -> bridged -> paid -> fulfilled, with
// expired before landing and review for every paid-but-not-delivered case ("Do not pay again"; owner script exits).

/** Injectable settings (the lead may move these into config.ts; see the hand-back). */
export const orderSettings = {
  usdg: () => config.USDG_ADDRESS,
  allowedDepositories: () => config.RELAY_ALLOWED_TARGETS,
  /** KestrelCheckout; empty: no order can land on the contract path. */
  checkout: () => config.CHECKOUT_ADDRESS,
  /** Robinhood Chain; a local fork (31337) carries 4663 state. */
  chainId: () => config.CHAIN_ID,
  /** A landed route or an unpaid invoice older than this goes to review (spec: 30 minutes). */
  stuckSec: 1800,
  /** Provider issue calls per order with the same idem key: the first and one retry. */
  maxIssueAttempts: 2,
  sweepEveryMs: 10_000,
  eventsEveryMs: 5_000,
  topupsEveryMs: 15_000,
  lockMs: 60_000,
};

export const orderDeps: {
  provider: () => CardProvider;
  receipts: () => ReceiptReader;
  relayStatus: (requestId: string) => Promise<RelayRequestState>;
  now: () => number;
  alert: typeof sendAlert;
} = {
  provider: () => getProvider(),
  receipts: () => publicClient,
  relayStatus: relayRequestStatus,
  now: () => Date.now(),
  alert: sendAlert,
};

export type ReviewReason =
  | 'landed_after_expiry'
  | 'paid_without_landed_payment'
  | 'submitted_tx_missing_after_expiry'
  | 'relay_refund'
  | 'relay_failure'
  | 'relay_stuck'
  | 'invoice_failed_after_bridge'
  | 'invoice_expired_after_bridge'
  | 'invoice_unpaid_after_bridge'
  | 'provider_rejected_issue'
  | 'provider_issue_failed';

async function toReview(order: OrderRow, reason: ReviewReason, detail: Record<string, unknown> = {}) {
  const row = await transition(order.id, order.status, 'review', { actor: 'worker', reason, detail });
  await orderDeps.alert(`order-review:${order.id}`, 'critical', 'Order needs review: do not pay again.', {
    orderId: order.id,
    supportId: row.supportId,
    reason,
    relayRequestId: order.relayRequestId,
  });
  return row;
}

/** USD micros of the Relay deposit (for ETH, priced at the order's Chainlink price). */
const depositUsd = (o: OrderRow) => o.totalMicros - o.kestrelFeeMicros;

/**
 * The KestrelCheckout order rebuilt from the stored row (what the service signed off and the buyer's call carries):
 * the deposit id comes from the stored depositErc20 call, deadline = the price lock in seconds. Null if unreadable.
 */
function contractOrderHash(order: OrderRow, op: BuiltOpRow): { orderHash: Hex; depositId: Hex } | null {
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

/** Records how the payment landed (built_ops.pay_path), inside the landed transition. */
const setPayPath = (tx: DbOrTx, opId: bigint, path: 'batch' | 'contract') =>
  tx.update(builtOps).set({ payPath: path }).where(eq(builtOps.id, opId));

/** Ledger rows when a payment lands: the deposit into Relay and the Kestrel fee, both from the buyer. */
async function postLanded(tx: DbOrTx, order: OrderRow, op: BuiltOpRow): Promise<void> {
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
  if (op.feeAmount > 0n)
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

/** The row's Relay deposit id, read from its stored depositErc20 call; null if unreadable. */
function depositIdOf(op: BuiltOpRow): string | null {
  const deposit = (op.calls as { data: Hex }[])[0];
  if (!deposit) return null;
  try {
    const d = decodeFunctionData({ abi: depositoryAbi, data: deposit.data });
    if (d.functionName !== 'depositErc20') return null;
    return (d.args as readonly [string, string, bigint, Hex])[3].toLowerCase();
  } catch {
    return null;
  }
}

/**
 * built, one row of a bulk batch: the batch's ONE transaction pays every row, so the landed check runs on the whole
 * batch (every row's deposit by id, the summed fee) and each row lands on its own once that passes.
 */
async function stepBuiltBatch(order: OrderRow, op: BuiltOpRow): Promise<OrderRow | null> {
  const [batch] = await getDb()
    .select({ payTxHash: batches.payTxHash, payFeeTxHash: batches.payFeeTxHash, payFee: batches.payFee })
    .from(batches)
    .where(eq(batches.id, order.batchId as string));
  if (!batch) return null;
  const expired = orderDeps.now() >= order.invoiceExpiresAt.getTime();
  if (batch.payTxHash && (op.txState === 'submitted' || op.txState === 'none')) {
    let receipt = await readReceipt(orderDeps.receipts(), batch.payTxHash as Hex);
    // a 1-row batch paid call by call: the deposit and the fee are two transactions, checked together
    if (receipt && batch.payFeeTxHash) {
      const feeReceipt = await readReceipt(orderDeps.receipts(), batch.payFeeTxHash as Hex);
      receipt =
        feeReceipt && feeReceipt.status === 'success'
          ? { ...receipt, logs: [...receipt.logs, ...feeReceipt.logs] }
          : feeReceipt
            ? { ...receipt, status: 'reverted' }
            : null;
    }
    let result: LandedResult | null = null;
    if (receipt) {
      const rows: { depositId: string; depository: string; amount: bigint }[] = [];
      let fee = 0n;
      const siblings = await listBatchOrders(order.batchId as string);
      // every row's op, open or not: a sibling may already have landed and moved on, its deposit is in the same receipt
      const ops = await getDb()
        .select()
        .from(builtOps)
        .where(
          inArray(
            builtOps.orderId,
            siblings.map((o) => o.id),
          ),
        );
      for (const o of siblings) {
        const rowOp = o.id === order.id ? op : ops.find((x) => x.orderId === o.id);
        const id = rowOp ? depositIdOf(rowOp) : null;
        if (!rowOp || !id) {
          result = { landed: false, reason: 'deposit_mismatch' };
          break;
        }
        rows.push({ depositId: id, depository: rowOp.depository, amount: rowOp.amountIn });
        fee += rowOp.feeAmount;
      }
      if (!result && batch.payFee !== null && fee !== batch.payFee)
        result = { landed: false, reason: 'fee_amount_mismatch' };
      result ??= checkBatchLanded(receipt, {
        usdg: orderSettings.usdg(),
        buyer: order.payerAddress,
        rows,
        feeSafe: op.feeRecipient,
        fee,
        allowedDepositories: orderSettings.allowedDepositories(),
      });
    }
    if (!result) {
      if (expired && ageSec(order.invoiceExpiresAt) > orderSettings.stuckSec)
        return toReview(order, 'submitted_tx_missing_after_expiry', { txHash: batch.payTxHash });
      return null;
    }
    if (!result.landed) {
      await setTxState(op.id, result.reason === 'reverted' ? 'reverted' : 'refused', result.reason);
      if (result.reason !== 'reverted')
        await orderDeps.alert(
          `order-refused-tx:${order.id}`,
          'warning',
          'Submitted batch payment failed the landed check.',
          { orderId: order.id, batchId: order.batchId, reason: result.reason, path: 'batch' },
        );
      return getOrder(order.id);
    }
    await setTxState(op.id, 'landed', null);
    const landed = await transition(order.id, 'built', 'landed', {
      actor: 'worker',
      detail: {
        txHash: batch.payTxHash,
        block: result.blockNumber.toString(),
        path: 'batch',
        batchId: order.batchId,
      },
      also: async (tx) => {
        await setPayPath(tx, op.id, 'batch');
        await postLanded(tx, order, op);
      },
    });
    if (expired) return toReview(landed, 'landed_after_expiry');
    return landed;
  }
  if (expired || op.txState === 'reverted' || op.txState === 'refused') {
    let state: Awaited<ReturnType<CardProvider['invoiceState']>> | null = null;
    try {
      state = await orderDeps.provider().invoiceState(order.providerInvoiceId);
    } catch {
      state = null;
    }
    if (state === 'paid') return toReview(order, 'paid_without_landed_payment');
    if (expired || state === 'expired')
      return transition(order.id, 'built', 'expired', { actor: 'worker', detail: { invoiceState: state } });
  }
  return null;
}

/** built: landed check on the submitted tx, else expiry. */
async function stepBuilt(order: OrderRow): Promise<OrderRow | null> {
  const op = await getOpenBuiltOp(order.id);
  if (!op) return null;
  if (order.batchId) return stepBuiltBatch(order, op);
  const expired = orderDeps.now() >= order.invoiceExpiresAt.getTime();

  if (op.txHash && (op.txState === 'submitted' || op.txState === 'none')) {
    let result: LandedResult | null;
    let path: 'batch' | 'contract' = 'batch';
    if (order.payWith === 'ETH') {
      const hashes = [op.txHash, op.feeTxHash].filter((h): h is string => !!h) as Hex[];
      const sent = await Promise.all(hashes.map((h) => readSent(orderDeps.receipts(), h)));
      const calls = op.calls as { to: string; data: Hex; value: string }[];
      const [deposit, fee] = calls;
      if (sent.some((x) => x === null) || !deposit || !fee) result = null;
      else
        result = checkNativeLanded(sent as NonNullable<(typeof sent)[number]>[], {
          buyer: order.payerAddress,
          chainId: orderSettings.chainId(),
          deposit: { to: deposit.to, value: BigInt(deposit.value), data: deposit.data },
          fee: { to: fee.to, value: BigInt(fee.value), data: fee.data },
          allowedDepositories: orderSettings.allowedDepositories(),
        });
    } else {
      // One hash for an atomic batch; two (deposit, fee) when the wallet sent the calls one by one. The logs of both
      // receipts are checked together; a hash can serve only one order (unique index), so no transfer counts twice.
      const hashes = [op.txHash, op.feeTxHash].filter((h): h is string => !!h) as Hex[];
      const receipts = await Promise.all(hashes.map((h) => readReceipt(orderDeps.receipts(), h)));
      const receipt = receipts.some((r) => r === null)
        ? null
        : {
            status: receipts.every((r) => r?.status === 'success')
              ? ('success' as const)
              : ('reverted' as const),
            logs: receipts.flatMap((r) => r?.logs ?? []),
            blockNumber: receipts.reduce((m, r) => (r && r.blockNumber > m ? r.blockNumber : m), 0n),
          };
      const checkout = orderSettings.checkout();
      if (receipt && hashes.length === 1 && touchesCheckout(receipt.logs, checkout)) {
        // KestrelCheckout path (payWithPermit): judged by the r1a 6-point receipt rule, never by the batch rule
        path = 'contract';
        const rebuilt = contractOrderHash(order, op);
        result = rebuilt
          ? checkContractLanded(receipt, {
              checkout,
              usdg: orderSettings.usdg(),
              buyer: order.payerAddress,
              orderHash: rebuilt.orderHash,
              depositId: rebuilt.depositId,
              depository: op.depository,
              depositAmount: op.amountIn,
              feeSafe: op.feeRecipient,
              feeAmount: op.feeAmount,
              allowedDepositories: orderSettings.allowedDepositories(),
            })
          : { landed: false, reason: 'order_hash_mismatch' };
      } else
        result = receipt
          ? checkLanded(receipt, {
              usdg: orderSettings.usdg(),
              buyer: order.payerAddress,
              depository: op.depository,
              amountIn: op.amountIn,
              feeRecipient: op.feeRecipient,
              feeAmount: op.feeAmount,
              allowedDepositories: orderSettings.allowedDepositories(),
            })
          : null;
    }
    if (!result) {
      // Unknown yet. Past the invoice expiry plus the grace time, a person must look ("do not pay again").
      if (expired && ageSec(order.invoiceExpiresAt) > orderSettings.stuckSec)
        return toReview(order, 'submitted_tx_missing_after_expiry', { txHash: op.txHash });
      return null;
    }
    if (!result.landed) {
      await setTxState(op.id, result.reason === 'reverted' ? 'reverted' : 'refused', result.reason);
      if (result.reason !== 'reverted')
        await orderDeps.alert(
          `order-refused-tx:${order.id}`,
          'warning',
          'Submitted payment failed the landed check.',
          {
            orderId: order.id,
            reason: result.reason,
            path,
          },
        );
      return getOrder(order.id);
    }
    await setTxState(op.id, 'landed', null);
    const landed = await transition(order.id, 'built', 'landed', {
      actor: 'worker',
      // which way it was paid (batch or KestrelCheckout), also kept in built_ops.pay_path
      detail: { txHash: op.txHash, feeTxHash: op.feeTxHash, block: result.blockNumber.toString(), path },
      also: async (tx) => {
        await setPayPath(tx, op.id, path);
        await postLanded(tx, order, op);
      },
    });
    if (expired) return toReview(landed, 'landed_after_expiry');
    return landed;
  }

  // Nothing pending on chain. A paid invoice with no landed payment of ours is never "expired".
  if (expired || op.txState === 'reverted' || op.txState === 'refused') {
    let state: Awaited<ReturnType<CardProvider['invoiceState']>> | null = null;
    try {
      state = await orderDeps.provider().invoiceState(order.providerInvoiceId);
    } catch {
      state = null;
    }
    if (state === 'paid') return toReview(order, 'paid_without_landed_payment');
    if (expired || state === 'expired')
      return transition(order.id, 'built', 'expired', { actor: 'worker', detail: { invoiceState: state } });
  }
  return null;
}

/** landed: Relay request status. */
async function stepLanded(order: OrderRow): Promise<OrderRow | null> {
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

/** bridged: Provider invoice state. */
async function stepBridged(order: OrderRow): Promise<OrderRow | null> {
  let state: Awaited<ReturnType<CardProvider['invoiceState']>>;
  try {
    state = await orderDeps.provider().invoiceState(order.providerInvoiceId);
  } catch {
    return null;
  }
  if (state === 'paid') return transition(order.id, 'bridged', 'paid', { actor: 'worker' });
  if (state === 'failed') return toReview(order, 'invoice_failed_after_bridge');
  if (state === 'expired') return toReview(order, 'invoice_expired_after_bridge');
  if (ageSec(order.bridgedAt) > orderSettings.stuckSec) return toReview(order, 'invoice_unpaid_after_bridge');
  return null;
}

/** paid: one issue call with idem key = order id, at most one retry with the same key, never more. */
async function stepPaid(order: OrderRow): Promise<OrderRow | null> {
  const attempt = await claimIssueAttempt(order.id, orderSettings.maxIssueAttempts);
  if (attempt === null) return toReview(order, 'provider_issue_failed', { attempts: order.issueAttempts });
  try {
    const { cardId } = await orderDeps.provider().issue(order.providerInvoiceId, order.id);
    return transition(order.id, 'paid', 'fulfilled', {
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
    if (outcome === 'rejected') return toReview(order, 'provider_rejected_issue', detail);
    if (attempt >= orderSettings.maxIssueAttempts) return toReview(order, 'provider_issue_failed', detail);
    logger.warn({ orderId: order.id, ...detail }, 'provider issue failed; one retry left with the same key');
    return null;
  }
}

const STEPS: Partial<Record<OrderStatus, (o: OrderRow) => Promise<OrderRow | null>>> = {
  built: stepBuilt,
  landed: stepLanded,
  bridged: stepBridged,
  paid: stepPaid,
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

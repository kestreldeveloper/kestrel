import { erc20Abi, type Hex, parseEventLogs } from 'viem';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { relayDeps } from '../relay/client';
import { orderDeps, orderSettings } from './advance';
import { LATE_REASON } from './late';
import { claimsForOrder, claimsOnTxs } from './payments';
import {
  ethRefundInRange,
  getOrder,
  listByStatus,
  type OrderRow,
  type RelayRefundMatch,
  recordRelayRefund,
} from './repository';

// Relay refund matching (spec section 6): "Relay refunds are matched only from Relay addresses, for the exact amount,
// linked to the request id, recorded once." A refund is recorded only when ALL of these hold:
//   1. GET /intents/status/v3 for the order's request id says `refund` (final per the Relay docs, read 2026-12-19),
//      on origin chain 4663, and its `inTxHashes` holds the order's own deposit transaction (the link to the request);
//   2. one of its `txHashes` (outgoing) is a successful transaction on Robinhood Chain whose logs hold exactly one USDG
//      Transfer to the buyer, from a Relay address (the depository, or a solver address from GET /chains for 4663),
//      for exactly the order's deposit;
//   3. that transaction has not been recorded for any order (unique index on refunds.tx_hash and refunds.order_id).
// Anything short of that leaves the order where it is (review), for the owner. Relay notes refunds can arrive net of
// refund gas: such a refund is not "exact" and stays in review on purpose.
//
// An ETH refund leaves no log, so the worker never matches one. The owner closes it with settleEthRelayRefund, on the
// same facts 1 and 3 and, for 2, a plain ETH transfer (the transaction itself) from a Relay address to the buyer.

export type RelayStatusDetail = {
  status: string;
  inTxHashes: string[];
  txHashes: string[];
  originChainId: number | null;
  refundFailReason: string | null;
};

const HASH = /^0x[0-9a-f]{64}$/;
const ADDR = /^0x[0-9a-f]{40}$/;
const hashes = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => String(x).toLowerCase()).filter((x) => HASH.test(x)) : [];

/** GET /intents/status/v3 with the fields the match relies on. Null on any read or shape failure. */
export async function relayStatusDetail(requestId: string): Promise<RelayStatusDetail | null> {
  try {
    const res = await relayDeps.fetch(
      `${config.RELAY_API_URL}/intents/status/v3?requestId=${encodeURIComponent(requestId)}`,
      { method: 'GET', signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown> | null;
    if (!body || typeof body.status !== 'string') return null;
    return {
      status: body.status.toLowerCase(),
      inTxHashes: hashes(body.inTxHashes),
      txHashes: hashes(body.txHashes),
      originChainId: typeof body.originChainId === 'number' ? body.originChainId : null,
      refundFailReason: typeof body.refundFailReason === 'string' ? body.refundFailReason : null,
    };
  } catch {
    return null;
  }
}

let solverCache: { at: number; chainId: number; list: string[] } | null = null;

/** Relay's solver addresses for a chain (GET /chains, keyless), cached 10 minutes. Null when unreadable. */
export async function relaySolverAddresses(chainId: number): Promise<string[] | null> {
  const now = Date.now();
  if (solverCache && solverCache.chainId === chainId && now - solverCache.at < 600_000)
    return solverCache.list;
  try {
    const res = await relayDeps.fetch(`${config.RELAY_API_URL}/chains`, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { chains?: { id?: unknown; solverAddresses?: unknown }[] };
    const chain = body.chains?.find((c) => c.id === chainId);
    if (!chain || !Array.isArray(chain.solverAddresses)) return null;
    const list = chain.solverAddresses.map((a) => String(a).toLowerCase()).filter((a) => ADDR.test(a));
    solverCache = { at: now, chainId, list };
    return list;
  } catch {
    return null;
  }
}

/** Injectable for tests. */
export const relayRefundDeps = {
  status: relayStatusDetail,
  solvers: relaySolverAddresses,
};

export type RelayRefundCheck =
  | { matched: true; match: RelayRefundMatch }
  | {
      matched: false;
      reason:
        | 'not_matchable_status'
        | 'eth_not_matched'
        | 'status_unreadable'
        | 'not_refund'
        | 'refund_failed'
        | 'wrong_origin_chain'
        | 'deposit_not_linked'
        | 'senders_unreadable'
        | 'no_refund_tx'
        | 'refund_tx_unreadable'
        | 'no_exact_transfer'
        | 'ambiguous_transfer';
    };

const MATCHABLE: ReadonlySet<OrderRow['status']> = new Set(['landed', 'bridged', 'review']);
const RELAY_CHAIN = 4663;

type RefuseReason = Extract<RelayRefundCheck, { matched: false }>['reason'];

/** Facts 1 above: Relay's refund of this order's claimed deposit, the transactions it names and who may have sent them. */
async function linkedRefund(
  order: OrderRow,
): Promise<{ reason: RefuseReason } | { senders: Set<string>; candidates: string[] }> {
  const fail = (reason: RefuseReason) => ({ reason });
  const detail = await relayRefundDeps.status(order.relayRequestId);
  if (!detail) return fail('status_unreadable');
  if (detail.refundFailReason) return fail('refund_failed');
  if (detail.status !== 'refund') return fail('not_refund');
  if (detail.originChainId !== null && detail.originChainId !== RELAY_CHAIN)
    return fail('wrong_origin_chain');
  // Linked by the order's CLAIMED deposit (r1b-money-01): a reported hash proves nothing, a claimed log does.
  const ours = [
    ...new Set((await claimsForOrder(order.id)).filter((c) => c.kind === 'deposit').map((c) => c.txHash)),
  ];
  if (!ours.some((h) => detail.inTxHashes.includes(h))) return fail('deposit_not_linked');
  const solvers = await relayRefundDeps.solvers(RELAY_CHAIN);
  if (!solvers) return fail('senders_unreadable');
  const senders = new Set([...orderSettings.allowedDepositories().map((a) => a.toLowerCase()), ...solvers]);
  const candidates = detail.txHashes.filter((h) => !ours.includes(h));
  if (candidates.length === 0) return fail('no_refund_tx');
  return { senders, candidates };
}

/** Checks every fact above. Reads only (Relay GETs and the chain); writes nothing. */
export async function matchRelayRefund(order: OrderRow): Promise<RelayRefundCheck> {
  const no = (reason: RefuseReason): RelayRefundCheck => ({
    matched: false,
    reason,
  });
  if (!MATCHABLE.has(order.status)) return no('not_matchable_status');
  // A native ETH refund leaves no log to check: the owner exit below proves it from the transaction.
  if (order.payWith !== 'USDG') return no('eth_not_matched');
  const link = await linkedRefund(order);
  if ('reason' in link) return no(link.reason);
  const { senders, candidates } = link;
  const usdg = orderSettings.usdg().toLowerCase();
  const buyer = order.payerAddress.toLowerCase();
  const found: RelayRefundMatch[] = [];
  for (const h of candidates) {
    let receipt: Awaited<ReturnType<ReturnType<typeof orderDeps.receipts>['getTransactionReceipt']>>;
    try {
      receipt = await orderDeps.receipts().getTransactionReceipt({ hash: h as Hex });
    } catch {
      // a txHashes entry on another chain is simply not here; only a hash we can read counts
      continue;
    }
    if (receipt.status !== 'success') continue;
    const transfers = parseEventLogs({
      abi: erc20Abi,
      eventName: 'Transfer',
      logs: receipt.logs.filter((l) => l.address.toLowerCase() === usdg),
      strict: true,
    });
    for (const t of transfers)
      if (t.args.to.toLowerCase() === buyer && senders.has(t.args.from.toLowerCase()))
        if (t.args.value === order.amountIn)
          found.push({
            orderId: order.id,
            from: order.status,
            txHash: h,
            sender: t.args.from.toLowerCase(),
            amount: t.args.value,
            logIndex: t.logIndex ?? -1,
            blockNumber: receipt.blockNumber,
          });
  }
  if (found.length > 1) return no('ambiguous_transfer');
  const [match] = found;
  if (!match) return no('no_exact_transfer');
  return { matched: true, match };
}

/**
 * Matches and records in one go. Returns the order's status afterwards and why it did not move (if it did not).
 * Safe to repeat: a second run on a refunded order is `not_matchable_status`.
 */
export async function settleRelayRefund(
  orderId: string,
): Promise<{ status: OrderRow['status'] | null; reason: string | null }> {
  const order = await getOrder(orderId);
  if (!order) return { status: null, reason: 'not_found' };
  const check = await matchRelayRefund(order);
  if (!check.matched) return { status: order.status, reason: check.reason };
  try {
    const row = await recordRelayRefund(check.match);
    await orderDeps.alert(`order-relay-refund:${orderId}`, 'warning', 'Relay refunded an order deposit.', {
      orderId,
      relayRequestId: order.relayRequestId,
      refundTx: check.match.txHash,
      note: 'The Kestrel fee stays in the fee Safe; refund it by the owner script only if goodwill is due.',
    });
    return { status: row.status, reason: null };
  } catch (e) {
    logger.warn({ orderId, err: (e as Error).message }, 'relay refund matched but not recorded');
    await orderDeps.alert(
      `order-relay-refund-unrecorded:${orderId}`,
      'critical',
      'Relay refund not recorded.',
      {
        orderId,
        refundTx: check.match.txHash,
        why: (e as Error).message,
      },
    );
    return { status: (await getOrder(orderId))?.status ?? null, reason: 'not_recorded' };
  }
}

export type EthRefundResult = {
  status: OrderRow['status'] | null;
  reason: string | null;
  /** The wei a Relay transfer to the buyer carries, when one was found but its amount was not accepted. */
  amountWei?: bigint;
};

/**
 * Owner exit: Relay refunded an ETH order's deposit (scripts/refund-review.ts --match-relay). Proven, never typed in:
 * Relay's status for this request is `refund` and names the order's claimed deposit; exactly one of the transactions it
 * names is a successful plain ETH transfer from a Relay address to the buyer, mined after the deposit and not a payment
 * on record. The amount must be the whole deposit; when Relay kept its gas (at most 1%), the owner must name the exact
 * wei. An ETH refund made inside a contract call shows no transfer here, so it stays in review. Recorded once.
 */
export async function settleEthRelayRefund(
  orderId: string,
  o: { reason: string; amountWei?: bigint },
): Promise<EthRefundResult> {
  if (!o.reason.trim()) throw new AppError('VALIDATION', 'Give a reason.');
  const order = await getOrder(orderId);
  if (!order) return { status: null, reason: 'not_found' };
  const stay = (reason: string, amountWei?: bigint): EthRefundResult => ({
    status: order.status,
    reason,
    ...(amountWei === undefined ? {} : { amountWei }),
  });
  if (order.status !== 'review') return stay('not_matchable_status');
  if (order.payWith !== 'ETH') return stay('not_an_eth_order');
  const link = await linkedRefund(order);
  if ('reason' in link) return stay(link.reason);
  let depositBlock = 0n;
  for (const c of await claimsForOrder(order.id))
    if (c.kind === 'deposit' && c.block > depositBlock) depositBlock = c.block;
  const buyer = order.payerAddress.toLowerCase();
  const found: RelayRefundMatch[] = [];
  for (const h of link.candidates) {
    let tx: Awaited<ReturnType<ReturnType<typeof orderDeps.receipts>['getTransaction']>>;
    let receipt: Awaited<ReturnType<ReturnType<typeof orderDeps.receipts>['getTransactionReceipt']>>;
    try {
      tx = await orderDeps.receipts().getTransaction({ hash: h as Hex });
      receipt = await orderDeps.receipts().getTransactionReceipt({ hash: h as Hex });
    } catch {
      continue; // on another chain, or not mined: not proof
    }
    if (receipt.status !== 'success' || receipt.blockNumber <= depositBlock) continue;
    if (tx.to?.toLowerCase() !== buyer || !link.senders.has(tx.from.toLowerCase()) || tx.value === 0n)
      continue;
    if ((await claimsOnTxs(orderSettings.chainId(), [h])).size) continue;
    found.push({
      orderId: order.id,
      from: order.status,
      txHash: h,
      sender: tx.from.toLowerCase(),
      amount: tx.value,
      logIndex: -1,
      blockNumber: receipt.blockNumber,
      owner: { reason: o.reason },
    });
  }
  if (found.length > 1) return stay('ambiguous_transfer');
  const [match] = found;
  if (!match) return stay('no_exact_transfer');
  const named = match.amount === order.amountIn || match.amount === o.amountWei;
  if (!named || !ethRefundInRange(match.amount, order.amountIn))
    return stay('no_exact_transfer', match.amount);
  try {
    return { status: (await recordRelayRefund(match)).status, reason: null };
  } catch (e) {
    logger.warn({ orderId, err: (e as Error).message }, 'relay ETH refund proven but not recorded');
    return { status: (await getOrder(orderId))?.status ?? null, reason: 'not_recorded' };
  }
}

/** Review orders that a Relay refund may close (worker sweep and the daily reconciliation call this). */
export async function sweepRelayRefunds(): Promise<{ checked: number; refunded: number }> {
  const rows = (await listByStatus(['review'])).filter(
    (r) =>
      r.payWith === 'USDG' &&
      (r.reviewReason === 'relay_refund' ||
        r.reviewReason === 'relay_failure' ||
        r.reviewReason === 'relay_stuck' ||
        // Relay may send back a deposit that reached it after its quote ended
        r.reviewReason === LATE_REASON),
  );
  let refunded = 0;
  for (const r of rows) if ((await settleRelayRefund(r.id)).status === 'refunded') refunded++;
  return { checked: rows.length, refunded };
}

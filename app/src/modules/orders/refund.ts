import { encodeFunctionData, erc20Abi, getAddress, type Hex, hashTypedData, zeroAddress } from 'viem';
import type { OrderRow } from './repository';
import { RECHECKED_REVIEWS } from './states';

// Owner refund plan for orders in review (spec sections 3, 6, 11). This builds TEXT ONLY: the exact refund and the
// unsigned Safe transaction for the owners to propose and sign in their own Safe tool. Nothing here signs or sends.

export type SafeTx = {
  to: `0x${string}`;
  value: string;
  data: Hex;
  operation: 0;
  safeTxGas: string;
  baseGas: string;
  gasPrice: string;
  gasToken: `0x${string}`;
  refundReceiver: `0x${string}`;
  nonce: string | null;
};

export type RefundPlan = {
  orderId: string;
  supportId: string | null;
  reason: string | null;
  buyer: `0x${string}`;
  asset: 'USDG';
  chainId: number;
  /** USDG to send back (micros = USDG base units): the full USD value paid, or the deposit only. */
  amountMicros: string;
  amountUsdg: string;
  depositMicros: string;
  /** What the buyer paid with, and the deposit in that unit (USDG micros or wei). */
  paidWith: 'USDG' | 'ETH';
  paidAmountIn: string;
  feeMicros: string;
  relayRequestId: string;
  txHash: string | null;
  /** The on-chain proof the refund rests on: the claimed deposit (and fee) transactions. */
  depositTx: string;
  feeTx: string | null;
  safe: `0x${string}` | null;
  safeTx: SafeTx;
  /** EIP-712 SafeTx hash, only when the Safe and its nonce are known (to compare with what the Safe tool shows). */
  safeTxHash: Hex | null;
};

const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
    { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' },
    { name: 'baseGas', type: 'uint256' },
    { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' },
    { name: 'refundReceiver', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export const formatUsdg = (micros: bigint) =>
  `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, '0')}`;

/**
 * What a refund must rest on (security review r1b-money-03), read by owner.ts refundEvidence: the deposit (and fee) logs
 * this order claimed on chain, the Provider's invoice state, and whether a refund is already on the ledger.
 */
export type RefundEvidence = {
  depositTx: string | null;
  feeTx: string | null;
  /** null when the Provider could not be read. */
  invoiceState: string | null;
  refunded: boolean;
  /**
   * Audit MON-L2: the Relay route's state ('success', 'failure', 'refund', 'pending', 'waiting', 'unknown'). An owner
   * refund needs a final route that will not pay the buyer back by itself: 'success' or 'failure'.
   */
  relayState: string;
};

export class RefundRefused extends Error {
  constructor(public readonly why: string) {
    super(`No refund: ${why}`);
    this.name = 'RefundRefused';
  }
}

/** Throws RefundRefused unless the evidence allows a refund; returns the largest amount it proves (USD micros). */
export function provenRefund(
  order: OrderRow,
  ev: RefundEvidence | undefined,
): { deposit: bigint; max: bigint } {
  if (!ev?.depositTx)
    throw new RefundRefused('no deposit of this order is proven on chain (nothing to give back)');
  if (ev.refunded) throw new RefundRefused('a refund is already on the ledger');
  if (ev.invoiceState === null)
    throw new RefundRefused('the Provider invoice could not be read; it may already be paid');
  // the worker moves this order on as soon as it reads the invoice as paid (a top-up: credited); once it reads anything
  // else it says so in the review reason and leaves the order to the owner, and only then is a refund safe
  if (RECHECKED_REVIEWS.has(order.reviewReason) && ev.invoiceState !== 'paid')
    throw new RefundRefused(
      'the worker still checks this order with the Provider and may still deliver it; try again when the review reason has changed',
    );
  if (ev.invoiceState === 'paid')
    throw new RefundRefused('the Provider invoice is paid: deliver the card (markDelivered), do not refund');
  // MON-L2: while the Relay route is open it may still deliver or refund on its own (the buyer would be paid twice)
  if (ev.relayState === 'refund')
    throw new RefundRefused(
      'Relay refunded this deposit to the buyer on chain: the worker records it (relay refund), do not refund again',
    );
  if (ev.relayState !== 'success' && ev.relayState !== 'failure')
    throw new RefundRefused(
      `the Relay route is not final (${ev.relayState || 'unknown'}); it may still deliver or refund. Try again later`,
    );
  const deposit = order.totalMicros - order.kestrelFeeMicros;
  return { deposit, max: ev.feeTx ? order.totalMicros : deposit };
}

export function refundPlan(
  order: OrderRow,
  opts: { usdg: string; chainId: number; safe: string | null; nonce: bigint | null; feeToo?: boolean },
  evidence?: RefundEvidence,
): RefundPlan {
  const proven = provenRefund(order, evidence);
  const buyer = getAddress(order.payerAddress);
  // Refunds are USDG on Robinhood Chain only (spec section 11): an ETH order is refunded its USD value at the price it
  // was built with (total_micros), never in ETH. Never more than the chain proves: the fee only with a claimed fee.
  const deposit = proven.deposit;
  const amount = opts.feeToo === false ? deposit : proven.max;
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [buyer, amount] });
  const safeTx: SafeTx = {
    to: getAddress(opts.usdg),
    value: '0',
    data,
    operation: 0,
    safeTxGas: '0',
    baseGas: '0',
    gasPrice: '0',
    gasToken: zeroAddress,
    refundReceiver: zeroAddress,
    nonce: opts.nonce === null ? null : opts.nonce.toString(),
  };
  const safe = opts.safe ? getAddress(opts.safe) : null;
  const safeTxHash =
    safe && opts.nonce !== null
      ? hashTypedData({
          domain: { chainId: opts.chainId, verifyingContract: safe },
          types: SAFE_TX_TYPES,
          primaryType: 'SafeTx',
          message: {
            to: safeTx.to,
            value: 0n,
            data,
            operation: 0,
            safeTxGas: 0n,
            baseGas: 0n,
            gasPrice: 0n,
            gasToken: zeroAddress,
            refundReceiver: zeroAddress,
            nonce: opts.nonce,
          },
        })
      : null;
  return {
    orderId: order.id,
    supportId: order.supportId,
    reason: order.reviewReason,
    buyer,
    asset: 'USDG',
    chainId: opts.chainId,
    amountMicros: amount.toString(),
    amountUsdg: formatUsdg(amount),
    depositMicros: deposit.toString(),
    paidWith: order.payWith,
    paidAmountIn: order.amountIn.toString(),
    feeMicros: order.kestrelFeeMicros.toString(),
    relayRequestId: order.relayRequestId,
    txHash: order.txHash,
    depositTx: (evidence as RefundEvidence).depositTx as string,
    feeTx: (evidence as RefundEvidence).feeTx,
    safe,
    safeTx,
    safeTxHash,
  };
}

import { encodeFunctionData, erc20Abi, getAddress, type Hex, hashTypedData, zeroAddress } from 'viem';
import type { OrderRow } from './repository';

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

export function refundPlan(
  order: OrderRow,
  opts: { usdg: string; chainId: number; safe: string | null; nonce: bigint | null; feeToo?: boolean },
): RefundPlan {
  const buyer = getAddress(order.payerAddress);
  // Refunds are USDG on Robinhood Chain only (spec section 11): an ETH order is refunded its USD value at the price it
  // was built with (total_micros), never in ETH.
  const deposit = order.totalMicros - order.kestrelFeeMicros;
  const amount = opts.feeToo === false ? deposit : order.totalMicros;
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
    safe,
    safeTx,
    safeTxHash,
  };
}

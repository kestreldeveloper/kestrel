import { decodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';
import { z } from 'zod';
import { logger } from '../../lib/logger';
import { NATIVE, quoteRequestId, RELAY_CHAIN_NAMES, type RelayQuote } from '../relay/client';

// The quote guard (spec section 3, crypto-neobank): the buyer signs what a live Relay quote returns, so a wrong or
// hostile quote must never reach the signature prompt. It binds the deposit call to the order Relay settles by
// (protocol.v2.orderId) instead of trusting the echoed details. Ported from the earlier card project and tightened:
// origin-chain refunds go only to the buyer.

export const depositoryAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);

const Amount = z.string().regex(/^\d+$/);
const RelayOrder = z.object({
  orderId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  hubType: z.literal('onchain'),
  orderData: z.object({
    inputs: z
      .array(
        z.object({
          payment: z.object({ chainId: z.string(), currency: z.string(), amount: Amount }),
          refunds: z.array(z.object({ chainId: z.string(), recipient: z.string(), currency: z.string() })),
        }),
      )
      .length(1),
    output: z.object({
      chainId: z.string(),
      payments: z
        .array(z.object({ recipient: z.string(), currency: z.string(), minimumAmount: Amount }))
        .length(1),
      calls: z.array(z.unknown()).length(0),
    }),
  }),
  paymentDetails: z.object({
    chainId: z.string(),
    depository: z.string(),
    currency: z.string(),
    amount: Amount,
  }),
});

export class QuoteRefused extends Error {
  constructor(public readonly why: string) {
    super(`Relay quote refused: ${why}`);
    this.name = 'QuoteRefused';
  }
}

export type QuoteExpect = {
  /** The buyer's account: signs, deposits, receives refunds. */
  buyer: string;
  originChainId: number;
  /** The token the buyer pays with on the origin chain, or NATIVE for ETH. */
  originCurrency: string;
  /** Invoice: where and how much the Provider must receive. */
  recipient: string;
  destChainId: number;
  destCurrency: string;
  outUnits: bigint;
  /** Most the buyer may spend, in origin units (USDG micros, wei, ...). */
  maxIn: bigint;
  allowedTargets: string[];
};

export type CheckedQuote = {
  amountIn: bigint;
  requestId: string;
  /** The Relay deposit id (protocol.v2.orderId) the depositErc20 / depositNative call carries: the chain key the
   * worker matches the RelayErc20Deposit / RelayNativeDeposit event by. Distinct from the request id by design. */
  depositId: string;
  depository: `0x${string}`;
  deposit: { to: `0x${string}`; data: Hex; value: bigint };
  native: boolean;
};

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function decodeApprove(data: string): { spender: string; amount: bigint } | null {
  try {
    const d = decodeFunctionData({ abi: erc20Abi, data: data as Hex });
    if (d.functionName !== 'approve') return null;
    const [spender, amount] = d.args as readonly [string, bigint];
    return { spender: spender.toLowerCase(), amount };
  } catch {
    return null;
  }
}

/** Throws QuoteRefused unless the quote pays exactly the invoice from the buyer, within the cap. */
export function assertQuoteIsSafe(q: RelayQuote, e: QuoteExpect): CheckedQuote {
  const refuse = (why: string): never => {
    logger.warn({ why }, 'relay quote refused');
    throw new QuoteRefused(why);
  };
  const originName = RELAY_CHAIN_NAMES[e.originChainId];
  const destName = RELAY_CHAIN_NAMES[e.destChainId];
  if (!originName || !destName) refuse('chain not supported');
  const requestId = quoteRequestId(q);
  if (!requestId) refuse('no single request id');
  // r1b-money-04: the request id the worker polls must be the one Relay itself names for status, on every step and at
  // the top level. (The deposit id is a different value by design; the chain side is keyed on it, not on this one.)
  const top = (q as { requestId?: unknown }).requestId;
  if (top !== undefined && (typeof top !== 'string' || !eq(top, requestId as string)))
    refuse('request id differs from the quote request id');
  for (const s of q.steps)
    for (const item of s.items) {
      const endpoint = item.check?.endpoint;
      if (endpoint === undefined) continue;
      const named = new URLSearchParams(endpoint.split('?')[1] ?? '').get('requestId');
      if (!named || !eq(named, requestId as string)) refuse('status check names another request id');
    }
  const amountIn = BigInt(q.details.currencyIn.amount);
  if (amountIn <= 0n) refuse('no input');
  if (amountIn > e.maxIn) refuse('input above the cap');
  if (BigInt(q.details.currencyOut.amount) < e.outUnits) refuse('output below the invoice');
  if (!q.details.recipient || !eq(q.details.recipient, e.recipient))
    refuse('recipient is not the invoice address');

  const native = eq(e.originCurrency, NATIVE);
  const txs = q.steps.flatMap((s) => s.items.map((i) => i.data));
  for (const tx of txs) {
    if (tx.chainId !== e.originChainId) refuse('call on another chain');
    const value = BigInt(tx.value || '0');
    if (eq(tx.to, e.originCurrency) && !native) {
      if (value !== 0n) refuse('sends native value');
      const call = decodeApprove(tx.data);
      if (!call) refuse('token call other than approve');
      else if (!e.allowedTargets.includes(call.spender)) refuse('approve for an unknown spender');
      else if (call.amount > amountIn) refuse('approve above the input');
    } else if (!e.allowedTargets.includes(tx.to.toLowerCase())) refuse('call to an unknown contract');
    else if (value !== (native ? amountIn : 0n))
      refuse(native ? 'native value is not the input' : 'sends native value');
  }

  const parsed = RelayOrder.safeParse((q.protocol as { v2?: unknown } | undefined)?.v2);
  if (!parsed.success) refuse('order missing or not a single plain payment');
  const o = (parsed as { data: z.infer<typeof RelayOrder> }).data;
  const pd = o.paymentDetails;
  if (pd.chainId !== originName || !eq(pd.currency, e.originCurrency) || BigInt(pd.amount) !== amountIn)
    refuse('order payment details differ');
  if (!e.allowedTargets.includes(pd.depository.toLowerCase())) refuse('order depository unknown');

  const deposits = native ? txs : txs.filter((t) => !eq(t.to, e.originCurrency));
  if (deposits.length !== 1) refuse('not exactly one deposit call');
  const dep = deposits[0] as (typeof txs)[number];
  if (!eq(dep.to, pd.depository)) refuse('deposit to another depository');
  let depositor = '';
  let id = '';
  try {
    const d = decodeFunctionData({ abi: depositoryAbi, data: dep.data as Hex });
    if (native) {
      if (d.functionName !== 'depositNative') refuse('ETH payment is not a native deposit');
      [depositor, id] = d.args as readonly [string, string];
    } else {
      if (d.functionName !== 'depositErc20') refuse('token payment is not a token deposit');
      const [who, token, amount, orderId] = d.args as readonly [string, string, bigint, string];
      if (!eq(token, e.originCurrency)) refuse('deposit token differs');
      if (amount !== amountIn) refuse('deposit amount differs');
      depositor = who;
      id = orderId;
    }
  } catch (err) {
    if (err instanceof QuoteRefused) throw err;
    refuse('deposit call does not decode');
  }
  if (!eq(depositor, e.buyer)) refuse('deposit depositor is not the buyer');
  if (!eq(id, o.orderId)) refuse('deposit id is not the order');

  const input = o.orderData.inputs[0] as (typeof o.orderData.inputs)[number];
  if (
    input.payment.chainId !== originName ||
    !eq(input.payment.currency, e.originCurrency) ||
    BigInt(input.payment.amount) !== amountIn
  )
    refuse('order input differs');
  for (const r of input.refunds) {
    // origin-chain refunds only to the buyer; a destination-chain refund may only go to the invoice address
    const ok =
      r.chainId === originName
        ? eq(r.recipient, e.buyer)
        : r.chainId === destName && eq(r.recipient, e.recipient);
    if (!ok) refuse('order refunds to a third party');
  }
  const out = o.orderData.output;
  const pay = out.payments[0] as (typeof out.payments)[number];
  if (out.chainId !== destName) refuse('order output chain differs');
  if (!eq(pay.recipient, e.recipient)) refuse('order recipient differs');
  if (!eq(pay.currency, e.destCurrency)) refuse('order output currency differs');
  if (BigInt(pay.minimumAmount) < e.outUnits) refuse('order minimum output below the invoice');

  return {
    amountIn,
    requestId: requestId as string,
    depositId: o.orderId.toLowerCase(),
    depository: dep.to.toLowerCase() as `0x${string}`,
    deposit: {
      to: dep.to.toLowerCase() as `0x${string}`,
      data: dep.data as Hex,
      value: native ? amountIn : 0n,
    },
    native,
  };
}

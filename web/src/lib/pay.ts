import { decodeFunctionData, encodeFunctionData, type Hex, parseSignature } from 'viem';
import {
  getAccount,
  getCapabilities,
  sendCalls,
  sendTransaction,
  signTypedData,
  waitForCallsStatus,
  waitForTransactionReceipt,
} from 'wagmi/actions';
import type { ApiCall, CheckoutContract } from './api';
import {
  type Allowed,
  type Call,
  type ContractMode,
  callsFromWire,
  checkoutPayAbi,
  contractFromWire,
  type DecodedBatch,
  decodeCheckoutBatch,
  decodeTopupBatch,
  PERMIT_TYPES,
} from './decode';
import { wagmiConfig } from './wagmi';

/** Wire calls to the decode's form, strictly (SDK-01, L-5): a canonical decimal value, even-length hex data. Throws
 * DecodeRefused on anything else, so a value like "-1", "0x10" or "1_0" never reaches the decode or the wallet. */
export const toCalls = (calls: (ApiCall & { chainId?: number })[]): Call[] => callsFromWire(calls);

/** `contract`: the one KestrelCheckout transaction (its hash is the payment). */
export type SendResult = { hashes: `0x${string}`[]; batched: boolean; contract?: boolean };

type Step = (msg: string) => void;

export async function supportsAtomic(account: `0x${string}`, chainId: number): Promise<boolean> {
  try {
    const caps = (await getCapabilities(wagmiConfig, { account, chainId })) as {
      atomic?: { status?: string };
    };
    return caps?.atomic?.status === 'supported' || caps?.atomic?.status === 'ready';
  } catch {
    return false;
  }
}

/**
 * Decode, then send. The decode runs again right here, on the exact calls handed to the wallet, and again before every
 * single prompt in the one-by-one path, so nothing reaches the wallet that the screen did not show.
 * `stillValid` is checked before each prompt (price lock); returning false stops before the next prompt.
 */
export async function decodeAndSend(opts: {
  account: `0x${string}`;
  chainId: number;
  calls: ApiCall[];
  allowed: Allowed;
  shownTotal: bigint;
  unit: 'USDG' | 'ETH';
  /**
   * A top-up from another chain: the chain the buyer picked on this site. The token and decimals come from the
   * pinned table for it (SDK-03), every call must be for it, and the wallet must be on it before each prompt.
   */
  topupFrom?: number;
  stillValid: () => boolean;
  onStep: Step;
}): Promise<SendResult> {
  const calls = toCalls(opts.calls);
  const topupFrom = opts.topupFrom;
  const check = (): DecodedBatch => {
    if (topupFrom === undefined) return decodeCheckoutBatch(calls, opts.allowed, opts.shownTotal, opts.unit);
    if (getAccount(wagmiConfig).chainId !== topupFrom)
      throw new Error('Your wallet is on another chain than the one this top-up is for. Nothing was sent.');
    return decodeTopupBatch(calls, opts.allowed, opts.shownTotal, topupFrom);
  };
  check();
  if (!opts.stillValid()) throw new Error('The price lock ended before signing. Get a new quote.');

  // An ETH fee is a plain transfer the server can only find as its own transaction (never inside a batch), so ETH
  // orders are always sent one by one, even by wallets that can batch.
  if (opts.unit !== 'ETH' && (await supportsAtomic(opts.account, opts.chainId))) {
    check();
    opts.onStep('Confirm the batch in your wallet');
    const { id } = await sendCalls(wagmiConfig, {
      account: opts.account,
      chainId: opts.chainId as never,
      calls: calls.map((c) => ({ to: c.to, data: c.data, value: c.value })),
      forceAtomic: true,
    });
    opts.onStep('Waiting for Robinhood Chain to include the batch');
    const status = await waitForCallsStatus(wagmiConfig, { id });
    if (status.status !== 'success') throw new Error('The wallet reports the batch did not go through.');
    const hashes = [...new Set((status.receipts ?? []).map((r) => r.transactionHash))];
    return { hashes, batched: true };
  }

  const hashes: `0x${string}`[] = [];
  for (const [i, c] of calls.entries()) {
    check();
    if (!opts.stillValid())
      throw new Error(
        i === 0
          ? 'The price lock ended before signing. Get a new quote.'
          : `The price lock ended after ${i} of ${calls.length} transactions. Nothing more will be asked; get a new quote.`,
      );
    opts.onStep(`Confirm transaction ${i + 1} of ${calls.length} in your wallet`);
    const hash = await sendTransaction(wagmiConfig, {
      account: opts.account,
      chainId: opts.chainId as never,
      to: c.to,
      data: c.data === '0x' ? undefined : c.data,
      value: c.value,
    });
    hashes.push(hash);
    opts.onStep(`Waiting for transaction ${i + 1} of ${calls.length}`);
    const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: opts.chainId as never });
    if (receipt.status !== 'success')
      throw new Error(`Transaction ${i + 1} reverted. Nothing after it was sent.`);
  }
  return { hashes, batched: false };
}

/**
 * The hashes the server checks: the one batch hash, or (sent one by one) the deposit and fee transactions in that
 * order. The approve transaction is not sent: the deposit's own transfer proves it worked.
 */
export function paymentHashes(
  decoded: DecodedBatch,
  res: { batched: boolean; hashes: string[]; contract?: boolean },
): string[] {
  if (res.batched || res.contract) return res.hashes.slice(-1);
  const pick = (kind: 'deposit' | 'fee') => res.hashes[decoded.lines.findIndex((l) => l.kind === kind)];
  return [pick('deposit'), pick('fee')].filter((h): h is string => typeof h === 'string');
}

/** Puts the buyer's permit signature into the payWithPermit call template (v, r, s were zero). */
export function fillPermitSignature(call: ApiCall, signature: Hex): ApiCall {
  const d = decodeFunctionData({ abi: checkoutPayAbi, data: call.data });
  const [order, deadline] = d.args;
  const sig = parseSignature(signature);
  const v = Number(sig.v ?? BigInt(sig.yParity + 27));
  return {
    ...call,
    data: encodeFunctionData({
      abi: checkoutPayAbi,
      functionName: 'payWithPermit',
      args: [order, deadline, v, sig.r, sig.s],
    }),
  };
}

/** The decode the screen shows for the contract path: the template call with its order and permit. */
export function decodeContract(
  contract: CheckoutContract,
  allowed: Allowed,
  shownTotal: bigint,
  call: ApiCall = contract.call,
): { mode: ContractMode; decoded: DecodedBatch } {
  const mode = contractFromWire({ order: contract.order, permitTypedData: contract.permitTypedData });
  return { mode, decoded: decodeCheckoutBatch(toCalls([call]), allowed, shownTotal, 'USDG', mode) };
}

/**
 * KestrelCheckout path for wallets without atomic batching: decode, ONE permit signature (no transaction), decode the
 * filled call again, then ONE transaction. Nothing reaches the wallet that the decode did not pass.
 */
export async function signAndSendContract(opts: {
  account: `0x${string}`;
  chainId: number;
  contract: CheckoutContract;
  allowed: Allowed;
  shownTotal: bigint;
  stillValid: () => boolean;
  onStep: Step;
}): Promise<SendResult> {
  const { mode } = decodeContract(opts.contract, opts.allowed, opts.shownTotal);
  if (!opts.stillValid()) throw new Error('The price lock ended before signing. Get a new quote.');
  opts.onStep('Sign the USDG permit in your wallet (a signature, not a transaction)');
  const p = mode.permit;
  const signature = await signTypedData(wagmiConfig, {
    account: opts.account,
    domain: {
      name: p.domain.name,
      version: p.domain.version,
      chainId: p.domain.chainId,
      verifyingContract: p.domain.verifyingContract as `0x${string}`,
    },
    types: PERMIT_TYPES,
    primaryType: 'Permit',
    message: {
      owner: p.message.owner as `0x${string}`,
      spender: p.message.spender as `0x${string}`,
      value: p.message.value,
      nonce: p.message.nonce,
      deadline: p.message.deadline,
    },
  });
  const call = fillPermitSignature(opts.contract.call, signature);
  decodeContract(opts.contract, opts.allowed, opts.shownTotal, call);
  if (!opts.stillValid())
    throw new Error('The price lock ended after the permit signature. Nothing was sent; get a new quote.');
  opts.onStep('Confirm the payment in your wallet');
  const hash = await sendTransaction(wagmiConfig, {
    account: opts.account,
    chainId: opts.chainId as never,
    to: call.to,
    data: call.data,
    value: 0n,
  });
  opts.onStep('Waiting for Robinhood Chain to include the payment');
  const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: opts.chainId as never });
  if (receipt.status !== 'success') throw new Error('The payment transaction reverted. No USDG moved.');
  return { hashes: [hash], batched: false, contract: true };
}

export function walletError(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string; name?: string };
  if (err?.name === 'UserRejectedRequestError' || /reject|denied/i.test(err?.message ?? ''))
    return 'You declined the request in your wallet. Nothing was sent.';
  return err?.shortMessage ?? err?.message ?? 'The wallet returned an error.';
}

import { decodeFunctionData, encodeFunctionData, type Hex, parseSignature } from 'viem';
import { getAccount, getCapabilities, sendTransaction, signTypedData } from 'wagmi/actions';
import type { ApiCall, CheckoutContract } from './api';
import {
  type Allowed,
  type Call,
  type ContractMode,
  callsFromWire,
  checkoutPayAbi,
  contractFromWire,
  type DecodedBatch,
  DecodeRefused,
  decodeCheckoutBatch,
  decodeTopupBatch,
  PERMIT_TYPES,
} from './decode';
import { type Fees, feesAddUp } from './money';
import { readEntry, setStep, stepOf } from './payJournal';
import {
  ask,
  isDeclined,
  knownHashes,
  type PayRef,
  PayStopped,
  refuseSettled,
  seedFor,
  sendBatch,
  sendOneByOne,
  startedPayment,
  UNKNOWN_ANSWER,
  waitForStep,
} from './paySend';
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

/** Without the fee Safe address the site cannot tell the Kestrel fee from a payment to someone else. */
export const NO_FEE_SAFE = 'This site has no fee Safe address configured, so it cannot take payments';
const needsFeeSafe = (feeSafe: string | undefined): void => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(feeSafe ?? '')) throw new DecodeRefused(NO_FEE_SAFE);
};

/** Why a payment must not be put to the wallet, before its calls are even read; null when nothing speaks against it. */
export function payRefusal(o: { feeSafe: string | undefined; fees?: Fees; cardLater?: boolean }): string | null {
  try {
    needsFeeSafe(o.feeSafe);
    if (o.fees && !feesAddUp(o.fees, o.cardLater))
      return 'The fee lines do not add up to the total sent by the API';
    return null;
  } catch (e) {
    return e instanceof DecodeRefused ? e.message : 'The fee lines could not be read';
  }
}

/**
 * What a page shows and acts on: the decoded lines, or why the wallet will not be asked. `read` is the decode of the
 * exact calls; it only counts when the site has a fee Safe and the fee lines shown add up to the total.
 */
export function checkPayment(
  o: Parameters<typeof payRefusal>[0],
  read: () => DecodedBatch,
): { ok: DecodedBatch } | { refused: string } {
  const refused = payRefusal(o);
  if (refused) return { refused };
  try {
    return { ok: read() };
  } catch (e) {
    return {
      refused:
        e instanceof DecodeRefused
          ? e.message
          : 'Will not ask for a signature: the payment could not be read.',
    };
  }
}

/**
 * Decode, then send. The decode runs again right here, on the exact calls handed to the wallet, and again before every
 * single prompt in the one-by-one path, so nothing reaches the wallet that the screen did not show.
 * `stillValid` is checked before each prompt (price lock); returning false stops before the next prompt. Once the
 * deposit is out it is no longer asked: what is left (the fee) must still be paid, or the order goes to review.
 * Called again for the same payment, it goes on where the journal says it stopped and never asks twice for a call that
 * was sent or may have been, nor for an order that has its payment (`ask`, paySend.ts). Throws PayStopped, which says
 * whether anything may have been sent.
 */
export async function decodeAndSend(opts: {
  /** The order or top-up being paid: what the journal keeps the steps under. */
  pay: PayRef;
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
  /** The hashes the server can be told, each time one more is known (the deposit before the fee is asked for). */
  onHashes?: (hashes: `0x${string}`[]) => void;
}): Promise<SendResult> {
  const calls = toCalls(opts.calls);
  const topupFrom = opts.topupFrom;
  const check = (): DecodedBatch => {
    if (topupFrom === undefined) {
      needsFeeSafe(opts.allowed.feeSafe);
      return decodeCheckoutBatch(calls, opts.allowed, opts.shownTotal, opts.unit);
    }
    if (getAccount(wagmiConfig).chainId !== topupFrom)
      throw new Error('Your wallet is on another chain than the one this top-up is for. Switch it, then go on.');
    return decodeTopupBatch(calls, opts.allowed, opts.shownTotal, topupFrom);
  };
  const decoded = check();
  refuseSettled(opts.pay.id);
  const started = startedPayment(opts.pay.id);
  if (!started && !opts.stillValid()) throw new Error('The price lock ended before signing. Get a new quote.');
  const onSent = () => {
    const known = knownHashes(readEntry(opts.pay.id));
    if (known.length > 0) opts.onHashes?.(known);
  };

  // An ETH fee is a plain transfer the server can only find as its own transaction (never inside a batch), so ETH
  // orders are always sent one by one, even by wallets that can batch. A payment already started stays as it was.
  const batched = started
    ? started.mode === 'batch'
    : opts.unit !== 'ETH' && (await supportsAtomic(opts.account, opts.chainId));
  if (batched) {
    const seed = seedFor(opts.pay, { ...opts, mode: 'batch', calls, kinds: ['batch'] });
    const hashes = await sendBatch({ seed, calls, check: () => void check(), onStep: opts.onStep, onSent });
    return { hashes, batched: true };
  }

  const seed = seedFor(opts.pay, { ...opts, mode: 'single', calls, kinds: decoded.lines.map((l) => l.kind) });
  const hashes = await sendOneByOne({
    seed,
    calls,
    check: (i, sent) => {
      check();
      if (sent || opts.stillValid()) return;
      throw new Error(
        i === 0
          ? 'The price lock ended before signing. Get a new quote.'
          : 'The price lock ended after the approval. No payment was sent; get a new quote.',
      );
    },
    onStep: opts.onStep,
    onSent,
  });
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
  pay: PayRef;
  account: `0x${string}`;
  chainId: number;
  contract: CheckoutContract;
  allowed: Allowed;
  shownTotal: bigint;
  stillValid: () => boolean;
  onStep: Step;
  onHashes?: (hashes: `0x${string}`[]) => void;
}): Promise<SendResult> {
  needsFeeSafe(opts.allowed.feeSafe);
  const { mode } = decodeContract(opts.contract, opts.allowed, opts.shownTotal);
  const seed = seedFor(opts.pay, {
    ...opts,
    mode: 'contract',
    calls: toCalls([opts.contract.call]),
    kinds: ['permit', 'payment'],
  });
  const onSent = () => {
    const known = knownHashes(readEntry(opts.pay.id));
    if (known.length > 0) opts.onHashes?.(known);
  };
  refuseSettled(opts.pay.id);
  // already sent once: only wait for it, never sign again
  const started = startedPayment(opts.pay.id);
  if (started) {
    const sent = started.digest === seed.digest ? stepOf(started, 1)?.hash : undefined;
    if (!sent) throw new PayStopped(UNKNOWN_ANSWER, 'unknown');
    opts.onStep('Waiting for Robinhood Chain to include the payment');
    return { hashes: [await waitForStep(seed, 1, sent, onSent)], batched: false, contract: true };
  }
  const locked = (why: string) => () => {
    if (!opts.stillValid()) throw new Error(why);
  };
  const p = mode.permit;
  const signature = await ask(seed, 0, {
    step: 'Sign the USDG permit in your wallet (a signature, not a transaction)',
    onStep: opts.onStep,
    check: locked('The price lock ended before signing. Get a new quote.'),
    prompt: () =>
      signTypedData(wagmiConfig, {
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
      }),
  });
  const call = fillPermitSignature(opts.contract.call, signature);
  decodeContract(opts.contract, opts.allowed, opts.shownTotal, call);
  const lateLock = locked('The price lock ended after the permit signature. Nothing was sent; get a new quote.');
  const hash = await ask(seed, 1, {
    step: 'Confirm the payment in your wallet',
    onStep: opts.onStep,
    check: lateLock,
    prompt: () =>
      sendTransaction(wagmiConfig, {
        account: opts.account,
        chainId: opts.chainId as never,
        to: call.to,
        data: call.data,
        value: 0n,
      }),
  });
  setStep(seed, { i: 1, state: 'sent', hash });
  onSent();
  opts.onStep('Waiting for Robinhood Chain to include the payment');
  return { hashes: [await waitForStep(seed, 1, hash, onSent)], batched: false, contract: true };
}

/** The text for anything thrown while paying. A stopped payment already says what was sent and what was not. */
export function walletError(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string };
  if (e instanceof PayStopped) return e.message;
  if (isDeclined(e)) return 'You declined the request in your wallet.';
  return err?.shortMessage ?? err?.message ?? 'The wallet returned an error.';
}

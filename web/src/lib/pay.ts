import {
  getCapabilities,
  sendCalls,
  sendTransaction,
  waitForCallsStatus,
  waitForTransactionReceipt,
} from 'wagmi/actions';
import type { ApiCall } from './api';
import { type Allowed, type Call, type DecodedBatch, decodeCheckoutBatch } from './decode';
import { wagmiConfig } from './wagmi';

export const toCalls = (calls: ApiCall[]): Call[] =>
  calls.map((c) => ({ to: c.to, data: c.data, value: BigInt(c.value) }));

export type SendResult = { hashes: `0x${string}`[]; batched: boolean };

type Step = (msg: string) => void;

async function supportsAtomic(account: `0x${string}`, chainId: number): Promise<boolean> {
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
  stillValid: () => boolean;
  onStep: Step;
}): Promise<SendResult> {
  const calls = toCalls(opts.calls);
  const check = (): DecodedBatch => decodeCheckoutBatch(calls, opts.allowed, opts.shownTotal, opts.unit);
  check();
  if (!opts.stillValid()) throw new Error('The price lock ended before signing. Get a new quote.');

  if (await supportsAtomic(opts.account, opts.chainId)) {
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
export function paymentHashes(decoded: DecodedBatch, res: { batched: boolean; hashes: string[] }): string[] {
  if (res.batched) return res.hashes.slice(-1);
  const pick = (kind: 'deposit' | 'fee') => res.hashes[decoded.lines.findIndex((l) => l.kind === kind)];
  return [pick('deposit'), pick('fee')].filter((h): h is string => typeof h === 'string');
}

export function walletError(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string; name?: string };
  if (err?.name === 'UserRejectedRequestError' || /reject|denied/i.test(err?.message ?? ''))
    return 'You declined the request in your wallet. Nothing was sent.';
  return err?.shortMessage ?? err?.message ?? 'The wallet returned an error.';
}

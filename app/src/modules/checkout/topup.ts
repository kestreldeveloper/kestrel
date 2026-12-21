import { type Hex, keccak256, toHex } from 'viem';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { getRedis } from '../../lib/redis';
import { type Call, DecodeRefused, decodeCheckoutBatch } from '../../shared/decode';
import { assessTopup } from '../fraud';
import { trackTopup } from '../orders/topups';
import { quoteRelay } from '../relay/client';
import { assertQuoteIsSafe, QuoteRefused } from './guard';
import { batchHash } from './service';

// Pay from another chain (spec section 3): stablecoins on Base, Arbitrum, Ethereum or BNB Chain arrive as USDG in the
// buyer's own account on Robinhood Chain through one Relay deposit the buyer signs on the source chain. The buyer then
// checks out with USDG as usual. Kestrel never holds the funds in between; a failed bridge refunds the buyer.

export const TOPUP_SOURCES: Record<
  number,
  { name: string; token: `0x${string}`; symbol: string; decimals: number }
> = {
  8453: { name: 'Base', token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', symbol: 'USDC', decimals: 6 },
  42161: {
    name: 'Arbitrum',
    token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    symbol: 'USDC',
    decimals: 6,
  },
  1: { name: 'Ethereum', token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', symbol: 'USDC', decimals: 6 },
  56: {
    name: 'BNB Chain',
    token: '0x55d398326f99059ff775485246999027b3197955',
    symbol: 'USDT',
    decimals: 18,
  },
};

export type Topup = {
  topupId: string;
  buyer: `0x${string}`;
  originChainId: number;
  token: string;
  usdgMicros: string;
  amountIn: string;
  decimals: number;
  relayRequestId: string;
  batchHash: Hex;
  calls: { to: `0x${string}`; data: Hex; value: string; chainId: number }[];
  createdAt: number;
};

const topupKey = (id: string) => `checkout:topup:${id}`;
const MIN_MICROS = 5_000_000n;
const MAX_MICROS = 5_000_000_000n;

export async function createTopup(req: {
  buyer: `0x${string}`;
  originChainId: number;
  usdgMicros: bigint;
}): Promise<Topup> {
  const src = TOPUP_SOURCES[req.originChainId];
  if (!src) throw new AppError('VALIDATION', 'That chain is not supported.');
  if (req.usdgMicros < MIN_MICROS || req.usdgMicros > MAX_MICROS)
    throw new AppError('VALIDATION', 'Top up between 5 and 5,000 USD.');
  await assessTopup(req.buyer);
  const scale = 10n ** BigInt(src.decimals - 6);
  const capMicros =
    req.usdgMicros +
    config.RELAY_MAX_FEE_MICROS +
    (req.usdgMicros * BigInt(config.RELAY_MAX_FEE_BPS)) / 10_000n;
  try {
    const q = await quoteRelay({
      user: req.buyer,
      recipient: req.buyer,
      originChainId: req.originChainId,
      originCurrency: src.token,
      destChainId: 4663,
      destCurrency: config.USDG_ADDRESS,
      outUnits: req.usdgMicros,
    });
    const checked = assertQuoteIsSafe(q, {
      buyer: req.buyer,
      originChainId: req.originChainId,
      originCurrency: src.token,
      recipient: req.buyer,
      destChainId: 4663,
      destCurrency: config.USDG_ADDRESS,
      outUnits: req.usdgMicros,
      maxIn: capMicros * scale,
      allowedTargets: config.RELAY_ALLOWED_TARGETS,
    });
    const calls: Call[] = q.steps.flatMap((s) =>
      s.items.map((i) => ({
        to: i.data.to.toLowerCase() as `0x${string}`,
        data: i.data.data as Hex,
        value: 0n,
      })),
    );
    // same check as the site: only approve + deposit of the source token, for this buyer, nothing above the input
    decodeCheckoutBatch(
      calls,
      {
        buyer: req.buyer,
        usdg: src.token,
        depositories: config.RELAY_ALLOWED_TARGETS,
        feeSafe: '0x0000000000000000000000000000000000000000',
      },
      checked.amountIn,
    );
    const t: Topup = {
      topupId: `top_${crypto.randomUUID().replaceAll('-', '')}`,
      buyer: req.buyer,
      originChainId: req.originChainId,
      token: src.token,
      usdgMicros: req.usdgMicros.toString(),
      amountIn: checked.amountIn.toString(),
      decimals: src.decimals,
      relayRequestId: checked.requestId,
      batchHash: batchHash(calls),
      calls: calls.map((c) => ({ to: c.to, data: c.data, value: '0', chainId: req.originChainId })),
      createdAt: Date.now(),
    };
    await getRedis().set(topupKey(t.topupId), JSON.stringify(t), 'EX', 3 * 24 * 3600, 'NX');
    await trackTopup(t.topupId); // put it on the poller's due list now (discovery by scan is the fallback)
    return t;
  } catch (error) {
    if (error instanceof QuoteRefused || error instanceof DecodeRefused)
      throw new AppError(
        'UPSTREAM_UNAVAILABLE',
        'The bridge route did not pass our checks. Please try again.',
      );
    throw error;
  }
}

export async function getTopup(id: string): Promise<Topup | null> {
  if (!/^top_[0-9a-f]{32}$/.test(id)) return null;
  const raw = await getRedis().get(topupKey(id));
  return raw ? (JSON.parse(raw) as Topup) : null;
}

/** Stable id for logs without the buyer address. */
export const topupTag = (t: Topup) => keccak256(toHex(t.topupId)).slice(0, 10);

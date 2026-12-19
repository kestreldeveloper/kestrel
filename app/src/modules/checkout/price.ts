import { parseAbi } from 'viem';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { publicClient } from '../../lib/viem';

// ETH price for the ETH checkout (spec section 3): Chainlink ETH/USD on Robinhood Chain and the Relay quote are two
// sources; more than ETH_PRICE_MAX_DIFF_BPS apart means a re-quote. A stale, zero or unreadable feed fails closed.

const feedAbi = parseAbi([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
]);

/** Injectable for tests. */
export const priceDeps = {
  read: async (): Promise<{ answer: bigint; updatedAt: bigint }> => {
    const [, answer, , updatedAt] = await publicClient.readContract({
      address: config.CHAINLINK_ETH_USD as `0x${string}`,
      abi: feedAbi,
      functionName: 'latestRoundData',
    });
    return { answer, updatedAt };
  },
  now: () => Date.now(),
};

/** USD per ETH with 8 decimals. */
export async function ethUsdPrice8(): Promise<bigint> {
  let r: { answer: bigint; updatedAt: bigint };
  try {
    r = await priceDeps.read();
  } catch {
    throw new AppError(
      'UPSTREAM_UNAVAILABLE',
      'The ETH price is unavailable. Please pay with USDG or try again.',
    );
  }
  const age = BigInt(Math.floor(priceDeps.now() / 1000)) - r.updatedAt;
  if (r.answer <= 0n || age > BigInt(config.ETH_PRICE_MAX_AGE_SEC) || age < -300n)
    throw new AppError(
      'UPSTREAM_UNAVAILABLE',
      'The ETH price is out of date. Please pay with USDG or try again.',
    );
  return r.answer;
}

/** USD micros worth of `wei` at `price8`, rounded down. */
export const weiToMicros = (wei: bigint, price8: bigint) => (wei * price8) / 10n ** 20n;
/** Wei needed for `micros` USD at `price8`, rounded up. */
export const microsToWeiUp = (micros: bigint, price8: bigint) => (micros * 10n ** 20n + price8 - 1n) / price8;
/** Wei that `micros` USD buys at `price8`, rounded down (for caps). */
export const microsToWeiDown = (micros: bigint, price8: bigint) => (micros * 10n ** 20n) / price8;

/** Relay's own USD value of the ETH input ("52.401679") in micros; null when absent or malformed. */
export function relayUsdMicros(amountUsd: unknown): bigint | null {
  if (typeof amountUsd !== 'string') return null;
  const m = /^(\d+)(?:\.(\d{1,18}))?$/.exec(amountUsd);
  if (!m) return null;
  return BigInt(m[1] as string) * 1_000_000n + BigInt((m[2] ?? '').slice(0, 6).padEnd(6, '0'));
}

/** True when the two prices of the same ETH input are within the allowed spread. */
export function pricesAgree(
  chainlinkMicros: bigint,
  relayMicros: bigint,
  maxDiffBps = config.ETH_PRICE_MAX_DIFF_BPS,
) {
  const diff = chainlinkMicros > relayMicros ? chainlinkMicros - relayMicros : relayMicros - chainlinkMicros;
  return chainlinkMicros > 0n && diff * 10_000n <= chainlinkMicros * BigInt(maxDiffBps);
}

import { config, secrets } from '../../config';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';

// Capped gas sponsorship (spec section 12: a few USD a day). Off unless SPONSOR_ENABLED and a bundler URL are set.
// Every sponsored operation reserves its worst-case cost in USD micros against a UTC-day budget and a per-org daily
// operation count, atomically in Redis. Any doubt (Redis down, no price, over a cap) means "not sponsored": the
// org's account pays its own gas in ETH.

export type SponsorRefusal = 'off' | 'op_cost' | 'daily_budget' | 'per_org' | 'no_price' | 'store';

/** Injectable for tests (config is frozen). */
export const sponsorSettings = {
  enabled: () => config.SPONSOR_ENABLED && secrets.BUNDLER_URL !== '',
  dailyMicros: () => config.SPONSOR_DAILY_BUDGET_USD_MICROS,
  maxOpMicros: () => config.SPONSOR_MAX_OP_USD_MICROS,
  perOrgDailyOps: () => config.SPONSOR_PER_ORG_DAILY_OPS,
};

const WEI = 10n ** 18n;
const DAY_TTL_S = 3 * 24 * 3600;

/** USD micros for a cost in wei at an ETH/USD price with 8 decimals, rounded up (the budget never under-counts). */
export function usdMicrosOf(costWei: bigint, ethUsdPrice8: bigint): bigint {
  if (costWei <= 0n || ethUsdPrice8 <= 0n) return 0n;
  const scale = WEI * 100n; // wei -> ETH, price8 -> micros (10^8 / 10^6)
  return (costWei * ethUsdPrice8 + scale - 1n) / scale;
}

export const utcDay = (now: Date): string => now.toISOString().slice(0, 10);
const dayKey = (day: string) => `sponsor:day:${day}`;
const orgKey = (orgId: string, day: string) => `sponsor:org:${orgId}:${day}`;

// KEYS[1] day spend, KEYS[2] org op count; ARGV cost, day cap, org op cap, ttl. Returns 1 ok, -1 budget, -2 org.
const RESERVE = `
local spent = tonumber(redis.call('GET', KEYS[1]) or '0')
local ops = tonumber(redis.call('GET', KEYS[2]) or '0')
if spent + tonumber(ARGV[1]) > tonumber(ARGV[2]) then return -1 end
if ops + 1 > tonumber(ARGV[3]) then return -2 end
redis.call('INCRBY', KEYS[1], ARGV[1])
redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[1], ARGV[4])
redis.call('EXPIRE', KEYS[2], ARGV[4])
return 1`;

export type Reservation = { orgId: string; day: string; costMicros: bigint };

/** Reserves the worst-case cost of one operation, or says why it is not sponsored. */
export async function reserveSponsor(input: {
  orgId: string;
  maxCostWei: bigint;
  ethUsdPrice8: bigint | null;
  now?: Date;
}): Promise<{ ok: true; reservation: Reservation } | { ok: false; reason: SponsorRefusal }> {
  if (!sponsorSettings.enabled()) return { ok: false, reason: 'off' };
  if (!input.ethUsdPrice8 || input.ethUsdPrice8 <= 0n) return { ok: false, reason: 'no_price' };
  const costMicros = usdMicrosOf(input.maxCostWei, input.ethUsdPrice8);
  if (costMicros <= 0n || costMicros > sponsorSettings.maxOpMicros()) return { ok: false, reason: 'op_cost' };
  const day = utcDay(input.now ?? new Date());
  let r: unknown;
  try {
    r = await getRedis().eval(
      RESERVE,
      2,
      dayKey(day),
      orgKey(input.orgId, day),
      costMicros.toString(),
      sponsorSettings.dailyMicros().toString(),
      String(sponsorSettings.perOrgDailyOps()),
      String(DAY_TTL_S),
    );
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'sponsor store unavailable; not sponsoring');
    return { ok: false, reason: 'store' };
  }
  if (r === -1) return { ok: false, reason: 'daily_budget' };
  if (r === -2) return { ok: false, reason: 'per_org' };
  if (r !== 1) return { ok: false, reason: 'store' };
  return { ok: true, reservation: { orgId: input.orgId, day, costMicros } };
}

/** Gives a reservation back (the operation was never sent). The org's op count is kept: retries still count. */
export async function releaseSponsor(r: Reservation): Promise<void> {
  try {
    await getRedis().decrby(dayKey(r.day), r.costMicros.toString());
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'sponsor release failed; the day budget stays reserved');
  }
}

/** What has been reserved today (USD micros). */
export async function sponsoredToday(now = new Date()): Promise<bigint> {
  return BigInt((await getRedis().get(dayKey(utcDay(now)))) ?? '0');
}

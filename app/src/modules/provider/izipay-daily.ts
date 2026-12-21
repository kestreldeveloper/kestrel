import { getRedis } from '../../lib/redis';
import { sha256 } from './domain';
import { ProviderError } from './types';

// izipay caps the cards an account may issue per day (UTC). Each order is counted once, before the issue call, so a
// replay of the same order still answers after the day is full. No email is kept here: the cardholder is the recipient.

/** KEYS: 1 pin (order counted), 2 the day's card count. ARGV: 1 daily limit. Returns 1, or -1 when the day is full. */
const COUNT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 1 end
local day = tonumber(redis.call('GET', KEYS[2]) or '0')
if day >= tonumber(ARGV[1]) then return -1 end
redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], 172800)
redis.call('SET', KEYS[1], '1', 'EX', 2592000)
return 1`;

export type DailySettings = { scope: string; limit: number };

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10).replaceAll('-', '');

/** Counts a new card for this order key, or refuses it before any izipay call (not_sent). */
export async function countCard(key: string, daily: DailySettings, now = Date.now()): Promise<void> {
  const prefix = `provider:izipay:${daily.scope}`;
  const n = await getRedis().eval(
    COUNT,
    2,
    `${prefix}:card:${sha256(key)}`,
    `${prefix}:cards:${utcDay(now)}`,
    String(daily.limit),
  );
  if (Number(n) !== 1) throw new ProviderError('not_sent', 'rate', 'DAILY_CARD_LIMIT');
}

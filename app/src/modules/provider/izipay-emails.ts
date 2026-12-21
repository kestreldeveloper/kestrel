import type { CardholderEmail } from '../../config';
import { getRedis } from '../../lib/redis';
import { sha256 } from './domain';
import { ProviderError } from './types';

// izipay requires a cardholder email on every card. Kestrel issues under a pool of TEAM emails from config
// (IZIPAY_CARDHOLDER_EMAILS), never a buyer's or recipient's address. Ported from the earlier card project's
// cards/emails.ts; Kestrel keeps the pick in Redis (slot per order key, use count per slot, sha256 per slot), not in a
// Postgres table. The raw email only ever goes to izipay: no answer, log or error carries it.

/**
 * One atomic step per new card: refuse past izipay's cards-per-day limit (UTC day), pick the least used active slot
 * under the per-email cap (lowest slot on a tie), and pin it to the order key so a replay sends the same email.
 * KEYS: 1 pin (order key -> slot), 2 per-slot use counts, 3 the day's card count, 4 per-slot email hashes.
 * ARGV: 1 daily limit, 2 per-email cap (0 = none), 3.. "slot:hash" of every active slot.
 * Returns the slot, -1 when the day is full, -2 when every email is full, -3 when a slot's email changed.
 */
const PICK = `
local pinned = redis.call('GET', KEYS[1])
if pinned then return tonumber(pinned) end
local day = tonumber(redis.call('GET', KEYS[3]) or '0')
if day >= tonumber(ARGV[1]) then return -1 end
local cap = tonumber(ARGV[2])
local best, bestUsed = nil, nil
for i = 3, #ARGV do
  local slot, hash = string.match(ARGV[i], '^(%d+):(%x+)$')
  local known = redis.call('HGET', KEYS[4], slot)
  if known and known ~= hash then return -3 end
  local used = tonumber(redis.call('HGET', KEYS[2], slot) or '0')
  if (cap == 0 or used < cap) and (best == nil or used < bestUsed) then best, bestUsed = slot, used end
end
if best == nil then return -2 end
redis.call('HINCRBY', KEYS[2], best, 1)
for i = 3, #ARGV do
  local slot, hash = string.match(ARGV[i], '^(%d+):(%x+)$')
  if slot == best then redis.call('HSET', KEYS[4], slot, hash) end
end
redis.call('INCR', KEYS[3])
redis.call('EXPIRE', KEYS[3], 172800)
redis.call('SET', KEYS[1], best, 'EX', 2592000)
return tonumber(best)`;

export const emailHash = (email: string) => sha256(email.trim().toLowerCase());

export type PoolSettings = {
  scope: string;
  emails: readonly CardholderEmail[];
  cardsPerEmail: number;
  dailyLimit: number;
};

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10).replaceAll('-', '');

/**
 * The cardholder email for a new card with this order key. Refuses before any izipay call (not_sent): no active email,
 * every email full, the day's cards used up, or a slot whose email changed under cards already issued (a moved email
 * would put new cards and their codes on the wrong inbox).
 */
export async function cardholderEmailFor(
  key: string,
  pool: PoolSettings,
  now = Date.now(),
): Promise<{ slot: number; email: string }> {
  const active = pool.emails.filter((e) => e.active);
  const prefix = `provider:izipay:${pool.scope}`;
  const slot = Number(
    await getRedis().eval(
      PICK,
      4,
      `${prefix}:email:pin:${sha256(key)}`,
      `${prefix}:email:used`,
      `${prefix}:cards:${utcDay(now)}`,
      `${prefix}:email:hash`,
      String(pool.dailyLimit),
      String(pool.cardsPerEmail),
      ...active.map((e) => `${e.slot}:${emailHash(e.email)}`),
    ),
  );
  if (slot === -1) throw new ProviderError('not_sent', 'rate', 'DAILY_CARD_LIMIT');
  if (slot === -3) throw new ProviderError('not_sent', 'unavailable', 'CARDHOLDER_EMAIL_CHANGED');
  // a pinned slot that was retired since still sends its own email (the card was asked for under it)
  const entry = pool.emails.find((e) => e.slot === slot);
  if (slot < 1 || !entry) throw new ProviderError('not_sent', 'unavailable', 'NO_CARDHOLDER_EMAIL');
  return { slot, email: entry.email };
}

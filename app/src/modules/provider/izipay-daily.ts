import { type AlertLevel, sendAlert } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { getRedis } from '../../lib/redis';
import { sha256 } from './domain';
import { type IssueClient, ProviderError } from './types';

// izipay caps the cards an account may issue per day (UTC). Whether it also counts issue requests nobody pays is not
// documented, so a request that may have reached izipay keeps its slot; a slot comes back only when every call that
// used it ended before the request was sent (`not_sent`). Each order is counted once, before the issue call, so a
// replay of the same order still answers after the day is full. One client network may take only a share of the day,
// an organisation that has paid before has its own share instead, and a part of the day is kept for buyers who have
// paid before. No email is kept here: the cardholder is the recipient.

/**
 * KEYS: 1 the day's card count, 2..n+1 one slot per order, then one count per client share.
 * ARGV: 1 n, 2 the most cards of the day this caller may reach, 3 calls starting now (0: only held), 4.. each share's cap.
 * All orders or none. A slot is a hash: `used` = calls that started and did not end as not_sent, `counts` = what to give
 * back. Returns {1, the day's count, orders newly counted}, {-1, count} (day full) or {-2, count} (share used up).
 */
const TAKE = `
local n = tonumber(ARGV[1])
local fresh = {}
for i = 2, n + 1 do if redis.call('EXISTS', KEYS[i]) == 0 then fresh[#fresh + 1] = KEYS[i] end end
local day = tonumber(redis.call('GET', KEYS[1]) or '0')
if #fresh > 0 then
  if day + #fresh > tonumber(ARGV[2]) then return {-1, day, 0} end
  local counts = { KEYS[1] }
  for i = n + 2, #KEYS do
    if tonumber(redis.call('GET', KEYS[i]) or '0') + #fresh > tonumber(ARGV[i - n + 2]) then return {-2, day, 0} end
    counts[#counts + 1] = KEYS[i]
  end
  for _, k in ipairs(counts) do
    redis.call('INCRBY', k, #fresh)
    redis.call('EXPIRE', k, 172800)
  end
  day = day + #fresh
  for _, k in ipairs(fresh) do
    redis.call('HSET', k, 'used', 0, 'counts', cjson.encode(counts))
    redis.call('EXPIRE', k, 2592000)
  end
end
for i = 2, n + 1 do redis.call('HINCRBY', KEYS[i], 'used', tonumber(ARGV[3])) end
return {1, day, #fresh}`;

/** KEYS: slots. ARGV: 1 calls that ended as not_sent (0: only give back what was never used). */
const GIVE_BACK = `
for _, k in ipairs(KEYS) do
  if redis.call('EXISTS', k) == 1 and redis.call('HINCRBY', k, 'used', 0 - tonumber(ARGV[1])) <= 0 then
    for _, c in ipairs(cjson.decode(redis.call('HGET', k, 'counts'))) do
      if tonumber(redis.call('GET', c) or '0') > 0 then redis.call('DECR', c) end
    end
    redis.call('DEL', k)
  end
end
return 1`;

export type DailySettings = {
  scope: string;
  limit: number;
  /** Percent of the day one client network (IPv4 address or IPv6 /64), and one IPv6 /48, may take. */
  netPct?: number;
  net48Pct?: number;
  /** Percent of the day one organisation that has paid before may take (instead of the network shares). */
  paidOrgPct?: number;
  /** Percent of the day kept for wallets and organisations that have paid before. */
  paidReservePct?: number;
};

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10).replaceAll('-', '');
const slotKey = (daily: DailySettings, key: string) => `provider:izipay:${daily.scope}:slot:${sha256(key)}`;
const shareOf = (limit: number, pct: number) => Math.max(1, Math.floor((limit * pct) / 100));

/** Injectable for tests. */
export const dailyDeps = { alert: sendAlert };

/** One alert per day and level (lib/alerts.ts alone would repeat it every hour). Never fails or delays the caller. */
async function alertOnce(
  daily: DailySettings,
  day: string,
  level: 'most' | 'public' | 'full',
  text: string,
  severity: AlertLevel,
): Promise<void> {
  try {
    const flag = `provider:izipay:${daily.scope}:alerted:${level}:${day}`;
    if ((await getRedis().set(flag, '1', 'EX', 172_800, 'NX')) !== 'OK') return;
    await dailyDeps.alert(`izipay-daily-${level}`, severity, text, { limit: daily.limit, day });
  } catch {
    // an alert never changes an order
  }
}

/** izipay's own answer that its day is full (other users of the account count too). */
export function alertDayFull(daily: DailySettings, now = Date.now()): void {
  void alertOnce(daily, utcDay(now), 'full', FULL_TEXT, 'critical');
}
const FULL_TEXT = 'izipay cards per day: the limit is reached, new cards are sold out for today';

async function take(
  keys: string[],
  daily: DailySettings,
  client: IssueClient | undefined,
  calls: 0 | 1,
  now: number,
): Promise<void> {
  const day = utcDay(now);
  const prefix = `provider:izipay:${daily.scope}`;
  const shares: { id: string; cap: number }[] = [];
  const share = (kind: string, id: string | null | undefined, pct: number | undefined) => {
    if (id && pct !== undefined) shares.push({ id: `${kind}:${id}`, cap: shareOf(daily.limit, pct) });
  };
  if (client?.paidOrg) share('org', client.paidOrg, daily.paidOrgPct);
  else {
    share('net', client?.net, daily.netPct);
    share('net48', client?.net48, daily.net48Pct);
  }
  const kept = Math.floor((daily.limit * (daily.paidReservePct ?? 0)) / 100);
  const run = async (most: number) =>
    (await getRedis().eval(
      TAKE,
      1 + keys.length + shares.length,
      `${prefix}:cards:${day}`,
      ...keys.map((k) => slotKey(daily, k)),
      ...shares.map((s) => `${prefix}:share:${s.id}:${day}`),
      String(keys.length),
      String(most),
      String(calls),
      ...shares.map((s) => String(s.cap)),
    )) as [number, number, number];
  let [answer, count, fresh] = await run(client?.paidOrg ? daily.limit : daily.limit - kept);
  // only the kept part is left: is it this buyer's to use?
  if (answer === -1 && kept > 0 && !client?.paidOrg && count + keys.length <= daily.limit) {
    if (await client?.paidBefore()) [answer, count, fresh] = await run(daily.limit);
    else
      void alertOnce(
        daily,
        day,
        'public',
        `izipay cards per day: ${count} of ${daily.limit} used; the rest is kept for buyers who have paid before`,
        'critical',
      );
  }
  if (answer === -2) throw new ProviderError('not_sent', 'rate', 'DAILY_CARD_SHARE');
  if (count >= daily.limit) void alertOnce(daily, day, 'full', FULL_TEXT, 'critical');
  if (answer !== 1) throw new ProviderError('not_sent', 'rate', 'DAILY_CARD_LIMIT');
  const most = Math.ceil(daily.limit * 0.7);
  if (fresh > 0 && count >= most && count < daily.limit)
    void alertOnce(
      daily,
      day,
      'most',
      `izipay cards per day: ${count} of ${daily.limit} used (70% or more)`,
      'warning',
    );
}

/** Counts a new card for this order key and one call for it, or refuses it before any izipay call (not_sent). */
export const countCard = (key: string, daily: DailySettings, now = Date.now(), client?: IssueClient) =>
  take([key], daily, client, 1, now);

/** A call for this key ended before its request was sent: its slot comes back unless another call used it. */
export async function cardNotSent(key: string, daily: DailySettings): Promise<void> {
  await getRedis().eval(GIVE_BACK, 1, slotKey(daily, key), '1');
}

/** Counts every order of a batch at once, or none. The returned function gives back the ones no call has used. */
export async function holdCards(
  keys: string[],
  daily: DailySettings,
  client?: IssueClient,
  now = Date.now(),
): Promise<() => Promise<void>> {
  await take(keys, daily, client, 0, now);
  return async () => {
    await getRedis().eval(GIVE_BACK, keys.length, ...keys.map((k) => slotKey(daily, k)), '0');
  };
}

/** What a buyer reads when the day (ours or izipay's own) or their share of it is used up; null for anything else. */
export function dailyLimitError(error: unknown, cards = 1): AppError | null {
  if (!(error instanceof ProviderError)) return null;
  if (error.code === 'DAILY_CARD_SHARE')
    return new AppError(
      'RATE_LIMITED',
      'The most new cards for one day from your network or organization is reached. Order fewer cards or try again tomorrow.',
    );
  if (error.code !== 'DAILY_CARD_LIMIT' && error.code !== 'DAILY_LIMIT_REACHED') return null;
  return new AppError(
    'NO_CAPACITY',
    cards > 1
      ? 'Not enough cards are left for today for this batch. Order fewer cards or try again tomorrow.'
      : 'Cards are sold out for today. Please try again tomorrow.',
  );
}

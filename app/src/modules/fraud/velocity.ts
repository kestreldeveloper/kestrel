import { createHash, randomBytes } from 'node:crypto';
import { keccak256, toHex } from 'viem';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { ipBucket, ipBucket48 } from '../../lib/ratelimit';
import { getRedis } from '../../lib/redis';

// Velocity (spec section 7; reviews r1b area A, r2, r3). ONE RULE for this area:
//   Only a proven buyer's own payments touch its wallet window, and every global cap is rationed per client.
// 1. Proven payments. A landed payment proves the buyer's own funds moved (the fee comes from the buyer: a USDG Transfer
//    from the buyer, `msg.sender == payer` in KestrelCheckout, an ETH fee transaction from the buyer; config.ts refuses
//    to boot in production with a zero fee). So a paid card is committed to the order's BUYER wallet (`c`, 24 h) and
//    to nothing else: never to tx.from, which is a bundler or relayer for smart wallets (r3-money-01). Unpaid quotes
//    hold the wallet only until their invoice expires (`q`), and hold it for at most VELOCITY_WALLET_HOLD_BUDGET_MIN
//    minutes of each 24 h in total, whoever quotes (r3-money-04); an org's own routes see only their own holds (r2-money-01).
// 2. Rationed caps. Every global cap on built, unpaid orders (`g`: public, org, new-org pool) has per-client shares
//    in the same atomic reserve: each network (IPv4 address or IPv6 /64) and each IPv6 /48 on the public cap; each org
//    on the org cap, with orgs that have no landed payment yet on a small pool and a smaller share. Unpaid orders occupy
//    every cap only until their invoice expires (r3-money-02). Retry-After is the time the needed members really leave.
//
// Every route that creates an order or a top-up RESERVES its cards and USD on every window it touches in ONE Lua script,
// BEFORE any Provider or Relay call: all windows or none. A reservation is committed when the order is built and released
// when the build fails before anything was created upstream; one that is neither still counts until it expires
// `VELOCITY_HOLD_SEC` later.
//
// Each window is a sorted set. Members:
//   p|<src>|<reservation>|<unit>|<micros>  pending, scored by reservation time; counts for the hold time
//   q|<src>|<orderId>|<micros>             a built, unpaid order, scored by the time it stops counting: its invoice
//                                          expiry (at most VELOCITY_WALLET_QUOTE_HOLD_MAX_SEC ahead); wallet and cap windows
//   c|<orderId>|<micros>                   committed, scored by commit time; counts for the window (24 h)
// `src` is who reserved: `pub` (public routes) or `o.<orgId>` (an org quote or batch, behind a session).
// Audit LIM-01: the recipient EMAIL window works like the wallet window. Unpaid quotes hold it only until their invoice
// expires (`q`), public holds on one email are cut to VELOCITY_EMAIL_HOLD_BUDGET_MIN minutes of each 24 h, an org's own
// routes count only paid cards plus their own holds, and a card is committed (`c`, 24 h) when its payment lands.

const DAY_MS = 24 * 3_600_000;
const HOUR_MS = 3_600_000;
/**
 * w wallet, e email, i network, i48 IPv6 /48, o org (daily windows); g a global unpaid cap; gn, g48, go the share of one
 * network, one /48 or one org in a global cap; tw, ti top-up windows.
 */
export type WindowKind = 'w' | 'e' | 'i' | 'i48' | 'o' | 'g' | 'gn' | 'g48' | 'go' | 'tw' | 'ti';
export const velocityKey = (kind: WindowKind, id: string) => `fraud:vel:${kind}:${id}`;
/** The global unpaid-order caps: public quotes, org quotes and batch rows, and the pool of orgs with nothing paid yet. */
export const unpaidKey = (share: 'pub' | 'org' | 'orgnew') => velocityKey('g', share);
const paidMarkerKey = (orderId: string) => `fraud:vel:paid:${orderId}`;
/** Set when a payment for one of the org's orders lands: the org then has a paid history (its full share). */
export const orgPaidKey = (orgId: string) => `fraud:vel:orgpaid:${orgId}`;
/** Held time a wallet has given out in the last 24 h (members `<q member>|<ms added>`, scored by commit time). */
export const holdBudgetKey = (wallet: string) => `fraud:vel:wh:${wallet.toLowerCase()}`;
/** Until when the wallet is already held by some quote (time before it costs nothing more). */
const holdUntilKey = (wallet: string) => `fraud:vel:whu:${wallet.toLowerCase()}`;
/** LIM-01: the same hold ledger and held-until time for one recipient email window (public holds only). */
export const emailHoldBudgetKey = (emailId: string) => `fraud:vel:eh:${emailId}`;
const emailHoldUntilKey = (emailId: string) => `fraud:vel:ehu:${emailId}`;
/** The email windows a built order holds, so its payment can commit the card there (LIM-01). */
const orderEmailsKey = (orderId: string) => `fraud:vel:oe:${orderId}`;

export type VelocityLimits = {
  wallet: { cards: number; usd: bigint };
  ip: { cards: number; usd: bigint };
  email: { cards: number; usd: bigint };
  org: { cards: number; usd: bigint };
  topupBuyer: number;
  topupIp: number;
  /** The IPv6 /48 tier: this many times the network limits (absent: IPV6_48_MULTIPLIER). */
  ip48Multiplier?: number;
  /** Built, unpaid orders at once, public and org caps (absent: the config values). */
  unpaidPerHour?: number;
  unpaidPerHourOrg?: number;
  /** Shares in percent (absent: the config values). */
  shares?: Partial<UnpaidShares>;
  /** Quote-hold minutes per wallet per 24 h from every source together (absent: config). */
  walletHoldBudgetMin?: number;
  /** Public quote-hold minutes per recipient email per 24 h (absent: config). */
  emailHoldBudgetMin?: number;
};

export type UnpaidShares = {
  /** One network (IPv4 address or IPv6 /64), percent of the public cap. */
  net: number;
  /** One IPv6 /48, percent of the public cap. */
  net48: number;
  /** One org with a landed payment, percent of the org cap. */
  org: number;
  /** One org with no landed payment yet, percent of the org cap. */
  newOrg: number;
  /** All orgs with no landed payment together, percent of the org cap. */
  newOrgPool: number;
};

/** Injectable for tests. `failOpen` is honoured only when NODE_ENV is test; production always fails closed. */
export const velocitySettings = {
  now: () => Date.now(),
  holdMs: (): number => config.VELOCITY_HOLD_SEC * 1000,
  /** The longest a built, unpaid order holds a window (it ends at the invoice expiry when that is sooner). */
  walletQuoteHoldMaxMs: (): number => config.VELOCITY_WALLET_QUOTE_HOLD_MAX_SEC * 1000,
  timeoutMs: 2_000,
  failOpen: false,
  /** The daily limits per window (config; tests lower them). */
  limits: (): VelocityLimits => ({
    wallet: { cards: config.VELOCITY_CARDS_PER_DAY, usd: config.VELOCITY_USD_PER_DAY },
    ip: { cards: config.VELOCITY_CARDS_PER_IP_DAY, usd: config.VELOCITY_USD_PER_IP_DAY },
    email: { cards: config.VELOCITY_CARDS_PER_EMAIL_DAY, usd: config.VELOCITY_USD_PER_EMAIL_DAY },
    org: { cards: config.VELOCITY_CARDS_PER_ORG_DAY, usd: config.VELOCITY_USD_PER_ORG_DAY },
    topupBuyer: config.TOPUP_QUOTES_PER_BUYER_DAY,
    topupIp: config.TOPUP_QUOTES_PER_IP_DAY,
    ip48Multiplier: config.IPV6_48_MULTIPLIER,
    unpaidPerHour: config.UNPAID_ORDERS_PER_HOUR,
    unpaidPerHourOrg: config.UNPAID_ORDERS_PER_HOUR_ORG,
    shares: configShares(),
    walletHoldBudgetMin: config.VELOCITY_WALLET_HOLD_BUDGET_MIN,
    emailHoldBudgetMin: config.VELOCITY_EMAIL_HOLD_BUDGET_MIN,
  }),
  /** Called with the number of units of every granted reservation (tests count them). */
  onGrant: (_units: number, _kind: 'cards' | 'topup'): void => undefined,
};

function configShares(): UnpaidShares {
  return {
    net: config.UNPAID_SHARE_NET_PCT,
    net48: config.UNPAID_SHARE_NET48_PCT,
    org: config.UNPAID_SHARE_ORG_PCT,
    newOrg: config.UNPAID_SHARE_NEW_ORG_PCT,
    newOrgPool: config.UNPAID_NEW_ORG_POOL_PCT,
  };
}

/** A client's share of a cap: `pct` percent, rounded down, at least one order. */
export const shareOf = (cap: number, pct: number): number => Math.max(1, Math.floor((cap * pct) / 100));

/** The recipient as the email window sees it: trimmed, lowercased, and without a +tag in the local part. */
export function velocityEmail(email: string): string {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at <= 0) return e;
  const local = e.slice(0, at);
  return `${local.split('+')[0] || local}@${e.slice(at + 1)}`;
}
export const emailWindowId = (email: string) => keccak256(toHex(velocityEmail(email)));
const hashNet = (bucket: string) =>
  createHash('sha256').update(`kestrel-velocity:${bucket}`).digest('hex').slice(0, 40);
/** One network: the IPv4 address or the IPv6 /64, hashed (the raw address is never stored). */
export const ipWindowId = (ip: string | null) => hashNet(ipBucket(ip || 'unknown'));
/** The IPv6 /48 the network sits in, hashed; null for IPv4 (r2-money-02). */
export const ip48WindowId = (ip: string | null): string | null => {
  const site = ipBucket48(ip || 'unknown');
  return site ? hashNet(site) : null;
};
/** Who holds a reservation: `pub` for the public routes, `o.<orgId>` for an org's own quotes and batches. */
export const velocitySource = (orgId: string | null | undefined): string =>
  orgId ? `o.${orgId.replace(/[^A-Za-z0-9_-]/g, '')}` : 'pub';

type Window = {
  kind: WindowKind;
  key: string;
  cards: number;
  usd: bigint | null;
  units: number[];
  /** How long a committed member counts. */
  windowMs: number;
  /** '' counts every hold; a source counts committed members plus that source's holds only. */
  scope: string;
  /** What a commit turns the reservation into: committed (`c`) or a hold until the invoice expiry (`q`). */
  onCommit: 'c' | 'q';
};

/**
 * KEYS: the windows. ARGV: hold cutoff, now, reservation id, source, then per key: card limit, USD limit (-1 = none),
 * units as "idx:micros,idx:micros", window ms, scope. Returns {1} or {0, key index, 'cards' | 'usd', retry ms}. The
 * retry is honest: the time until enough of the counted members really leave (a pending one after the hold time, a
 * quote hold at its invoice expiry, a committed one after the window) for this request to fit.
 */
const RESERVE = `
local holdCut, now, rid, src = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3], ARGV[4]
local holdMs = now - holdCut
local plan = {}
for i = 1, #KEYS do
  local k = KEYS[i]
  local b = 4 + (i - 1) * 5
  local cardLimit = tonumber(ARGV[b + 1])
  local usdLimit = tonumber(ARGV[b + 2])
  local windowMs = tonumber(ARGV[b + 4])
  local scope = ARGV[b + 5]
  local units = {}
  local add = 0
  for idx, micros in string.gmatch(ARGV[b + 3], '(%d+):(%d+)') do
    units[#units + 1] = { idx, micros }
    add = add + tonumber(micros)
  end
  redis.call('ZREMRANGEBYSCORE', k, '-inf', '(' .. (now - windowMs))
  local all = redis.call('ZRANGE', k, 0, -1, 'WITHSCORES')
  local n, usd = 0, 0
  local leaves = {}
  for j = 1, #all, 2 do
    local m, sc = all[j], tonumber(all[j + 1])
    local t = string.sub(m, 1, 2)
    if (t == 'p|' and sc < holdCut) or (t == 'q|' and sc < now) then
      redis.call('ZREM', k, m)
    elseif t == 'c|' or scope == '' or string.match(m, '^[pq]|([^|]+)|') == scope then
      local v = tonumber(string.match(m, '(%d+)$')) or 0
      n = n + 1
      usd = usd + v
      local leave = sc + windowMs
      if t == 'p|' then leave = sc + holdMs elseif t == 'q|' then leave = sc end
      leaves[#leaves + 1] = { leave, v }
    end
  end
  local overN = n + #units - cardLimit
  local overUsd = 0
  if usdLimit >= 0 then overUsd = usd + add - usdLimit end
  if overN > 0 or overUsd > 0 then
    table.sort(leaves, function(x, y) return x[1] < y[1] end)
    local freedN, freedUsd, at = 0, 0, now + windowMs
    for _, l in ipairs(leaves) do
      freedN = freedN + 1
      freedUsd = freedUsd + l[2]
      if freedN >= overN and freedUsd >= overUsd then
        at = l[1]
        break
      end
    end
    local what = 'cards'
    if overN <= 0 then what = 'usd' end
    return { 0, i, what, math.floor(math.max(1000, at - now)) }
  end
  plan[i] = units
end
for i = 1, #KEYS do
  for _, u in ipairs(plan[i]) do
    redis.call('ZADD', KEYS[i], now, 'p|' .. src .. '|' .. rid .. '|' .. u[1] .. '|' .. u[2])
  end
  redis.call('PEXPIRE', KEYS[i], tonumber(ARGV[4 + (i - 1) * 5 + 4]) + 3600000)
end
return { 1 }
`;

/**
 * KEYS: the windows, then for each hold budget its ledger and its held-until time. ARGV: hold cutoff; budgets as
 * "window index,budget ms,day cutoff,now" joined by ';' (or ''); then per window: key TTL ms,
 * "pending>member>score,...". Every pending member must still be live, or nothing is committed (returns 0): a
 * reservation that expired may have been counted out, and committing it then could pass a limit. r3-money-04: the
 * wallet counts as held while any quote hold on it is live; a new hold spends only the time it adds past what is
 * already held, and is cut short when the wallet's daily budget runs out (none left: no hold). So quotes from anyone
 * hold a wallet at most the budget's minutes a day.
 */
const COMMIT = `
local holdCut = tonumber(ARGV[1])
local budgets = {}
for a, b, c, d in string.gmatch(ARGV[2], '(%d+),(%d+),(%d+),(%d+)') do
  budgets[#budgets + 1] = { idx = tonumber(a), ms = tonumber(b), cut = tonumber(c), now = tonumber(d) }
end
local nw = #KEYS - 2 * #budgets
local byIdx = {}
for j, bg in ipairs(budgets) do
  bg.ledger, bg.untilKey = KEYS[nw + 2 * j - 1], KEYS[nw + 2 * j]
  byIdx[bg.idx] = bg
end
for i = 1, nw do
  for p in string.gmatch(ARGV[2 + (i - 1) * 2 + 2], '([^,>]+)>[^,>]+>[^,]+') do
    local s = redis.call('ZSCORE', KEYS[i], p)
    if not s or tonumber(s) < holdCut then return 0 end
  end
end
for _, bg in ipairs(budgets) do
  bg.used = 0
  redis.call('ZREMRANGEBYSCORE', bg.ledger, '-inf', '(' .. bg.cut)
  for _, m in ipairs(redis.call('ZRANGE', bg.ledger, 0, -1)) do
    bg.used = bg.used + (tonumber(string.match(m, '|(%d+)$')) or 0)
  end
  bg.covered = tonumber(redis.call('GET', bg.untilKey) or '0') or 0
end
for i = 1, nw do
  local bg = byIdx[i]
  for p, c, sc in string.gmatch(ARGV[2 + (i - 1) * 2 + 2], '([^,>]+)>([^,>]+)>([^,]+)') do
    redis.call('ZREM', KEYS[i], p)
    if bg and string.sub(c, 1, 2) == 'q|' then
      -- the window counts as held while any quote hold is live: only time past what is already covered is spent
      local want = tonumber(sc)
      local from = math.max(bg.covered, bg.now)
      local ext = math.min(math.max(0, want - from), math.max(0, bg.ms - bg.used))
      local ends = want
      if want > from then ends = from + ext end
      if ends > bg.now then
        redis.call('ZADD', KEYS[i], ends, c)
        if ext > 0 then
          redis.call('ZADD', bg.ledger, bg.now, c .. '|' .. math.floor(ext))
          bg.used = bg.used + ext
        end
        if ends > bg.covered then bg.covered = ends end
      end
    else
      redis.call('ZADD', KEYS[i], sc, c)
    end
  end
  redis.call('PEXPIRE', KEYS[i], ARGV[2 + (i - 1) * 2 + 1])
end
for _, bg in ipairs(budgets) do
  redis.call('PEXPIRE', bg.ledger, 90000000)
  redis.call('SET', bg.untilKey, math.floor(bg.covered), 'PX', 90000000)
end
return 1
`;

/**
 * A payment landed. KEYS: 1 the BUYER wallet's window, 2 the order's marker, 3 the org's paid marker, 4..6 the global
 * unpaid windows, 7.. the recipient email windows the order held (LIM-01: the paid card is committed there, and a card
 * past an email's daily limit in PAID cards is held for review like one past the wallet's). ARGV: order id, micros,
 * now, day cutoff, card limit, USD limit (-1 = none), key TTL ms, marker TTL ms, '1' when the owner attached the
 * payment, '1' when the order is an org's, org marker TTL ms, email card limit, email USD limit. Drops the order's
 * quote hold and its unpaid-order members, marks the org as paid, then commits one card to the buyer wallet unless that
 * would pass the wallet's limit on paid cards. Idempotent: the marker keeps the first answer. Returns 1 counted, 2
 * over.
 */
const PAY = `
local orderId, micros, now = ARGV[1], ARGV[2], tonumber(ARGV[3])
local prev = redis.call('GET', KEYS[2])
if prev == 'over' or prev == 'owner_over' then return 2 end
if prev then return 1 end
local tag = '|' .. orderId .. '|'
for _, m in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
  if string.sub(m, 1, 2) == 'q|' and string.find(m, tag, 1, true) then redis.call('ZREM', KEYS[1], m) end
end
for i = 4, #KEYS do
  for _, m in ipairs(redis.call('ZRANGE', KEYS[i], 0, -1)) do
    if string.find(m, tag, 1, true) then redis.call('ZREM', KEYS[i], m) end
  end
end
if ARGV[10] == '1' then redis.call('SET', KEYS[3], '1', 'PX', ARGV[11]) end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[4])
local n, usd = 0, 0
for _, m in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
  if string.sub(m, 1, 2) == 'c|' then
    n = n + 1
    usd = usd + (tonumber(string.match(m, '(%d+)$')) or 0)
  end
end
local usdLimit = tonumber(ARGV[6])
local over = n + 1 > tonumber(ARGV[5]) or (usdLimit >= 0 and usd + tonumber(micros) > usdLimit)
-- LIM-01: the email windows cap PAID cards too (a stranger's unpaid holds no longer do it for them)
local eLimit, eUsd = tonumber(ARGV[12]), tonumber(ARGV[13])
for i = 7, #KEYS do
  redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', '(' .. ARGV[4])
  local en, eu = 0, 0
  for _, m in ipairs(redis.call('ZRANGE', KEYS[i], 0, -1)) do
    if string.sub(m, 1, 2) == 'c|' then
      en = en + 1
      eu = eu + (tonumber(string.match(m, '(%d+)$')) or 0)
    end
  end
  if en + 1 > eLimit or (eUsd >= 0 and eu + tonumber(micros) > eUsd) then over = true end
end
if over then
  local mark = 'over'
  if ARGV[9] == '1' then mark = 'owner_over' end
  redis.call('SET', KEYS[2], mark, 'PX', ARGV[8])
  return 2
end
redis.call('ZADD', KEYS[1], now, 'c|' .. orderId .. '|' .. micros)
redis.call('PEXPIRE', KEYS[1], ARGV[7])
for i = 7, #KEYS do
  redis.call('ZADD', KEYS[i], now, 'c|' .. orderId .. '|' .. micros)
  redis.call('PEXPIRE', KEYS[i], ARGV[7])
end
redis.call('SET', KEYS[2], 'counted', 'PX', ARGV[8])
return 1
`;

function failOpenAllowed(): boolean {
  return velocitySettings.failOpen && config.NODE_ENV === 'test';
}

/** One Redis round trip with a time bound. Any failure refuses the request (fail closed). */
async function bounded<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('velocity store timeout')), velocitySettings.timeoutMs);
  });
  try {
    return await Promise.race([p, timeout]);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'fraud: velocity store unavailable, refusing');
    throw new AppError('UPSTREAM_UNAVAILABLE', 'The service is busy. Please try again shortly.', 503);
  } finally {
    clearTimeout(timer);
  }
}

export type VelocityRefusal = `${WindowKind}_${'cards' | 'usd'}`;

const refusalMessage = (r: VelocityRefusal): string =>
  r.startsWith('t')
    ? 'Daily top-up limit reached for this wallet or network. Try again tomorrow.'
    : r.startsWith('g')
      ? 'Too many unpaid orders from this network or organization right now. Pay one, or try again when one expires.'
      : 'Daily card limit reached for this wallet, email, network or organization. Try again later.';

/** 429: a buyer-side window, or this client's share of a global cap, is full. Retry-After: when it has room again. */
export class VelocityRefused extends AppError {
  constructor(
    public readonly refusal: VelocityRefusal,
    public readonly retryAfterSec?: number,
  ) {
    super('RATE_LIMITED', refusalMessage(refusal));
  }
}

/**
 * A global cap on built, unpaid orders is full (every client's share together). 503 with Retry-After, before any
 * Provider or Relay call, so a flood of junk quotes is shed before it fills the Provider lane.
 */
export class CapacityShed extends AppError {
  constructor(public readonly retryAfterSec: number) {
    super('NO_CAPACITY', 'Checkout is busy right now. Please try again in a few minutes.', 503);
  }
}

/** A granted reservation. Commit once with one order id per card, or release; both are safe to call once. */
export type VelocityHold = {
  readonly id: string;
  readonly units: number;
  /**
   * One order id per card; `expiresAt` (ms, one per card) is each order's invoice expiry, which ends its quote hold on
   * the buyer wallet and its place in the unpaid-order caps (absent: VELOCITY_WALLET_QUOTE_HOLD_MAX_SEC from now).
   */
  commit(orderIds: readonly string[], expiresAt?: readonly number[]): Promise<void>;
  release(): Promise<void>;
};

const OPEN_HOLD = (units: number): VelocityHold => ({
  id: 'open',
  units,
  commit: async () => undefined,
  release: async () => undefined,
});

async function reserve(
  windows: Window[],
  micros: bigint[],
  kind: 'cards' | 'topup',
  src: string,
  budgets: readonly { kind: WindowKind; key: string; ledger: string; until: string; ms: number }[] = [],
): Promise<VelocityHold> {
  const now = velocitySettings.now();
  const hold = velocitySettings.holdMs();
  const rid = randomBytes(12).toString('hex');
  const args: (string | number)[] = [now - hold, now, rid, src];
  for (const w of windows)
    args.push(
      w.cards,
      w.usd === null ? -1 : w.usd.toString(),
      w.units.map((u) => `${u}:${micros[u]}`).join(','),
      w.windowMs,
      w.scope,
    );
  let res: unknown;
  try {
    res = await bounded(getRedis().eval(RESERVE, windows.length, ...windows.map((w) => w.key), ...args));
  } catch (err) {
    if (failOpenAllowed()) {
      velocitySettings.onGrant(micros.length, kind);
      return OPEN_HOLD(micros.length);
    }
    throw err;
  }
  const out = res as [number, number?, string?, number?];
  if (out[0] !== 1) {
    const w = windows[(out[1] ?? 1) - 1];
    const retryAfterSec = Math.max(1, Math.ceil(Number(out[3] ?? 60_000) / 1000));
    if (w?.kind === 'g') {
      logger.info({ shed: w.key, units: micros.length, retryAfterSec }, 'fraud: unpaid-order cap reached');
      throw new CapacityShed(retryAfterSec);
    }
    const refusal = `${w?.kind ?? 'w'}_${out[2] === 'usd' ? 'usd' : 'cards'}` as VelocityRefusal;
    logger.info({ refused: refusal, units: micros.length, retryAfterSec }, 'fraud: velocity limit');
    throw new VelocityRefused(refusal, retryAfterSec);
  }
  velocitySettings.onGrant(micros.length, kind);
  const pending = (u: number) => `p|${src}|${rid}|${u}|${micros[u]}`;
  const plan = budgets
    .map((b) => ({ ...b, idx: windows.findIndex((w) => w.kind === b.kind && w.key === b.key) + 1 }))
    .filter((b) => b.idx > 0);
  let done = false;
  return {
    id: rid,
    units: micros.length,
    async commit(orderIds, expiresAt) {
      if (done) return;
      if (orderIds.length !== micros.length) throw new Error('velocity commit: one order id per card');
      const at = velocitySettings.now();
      const quoteEnd = at + velocitySettings.walletQuoteHoldMaxMs();
      const member = (w: Window, u: number) =>
        w.onCommit === 'q'
          ? `q|${src}|${orderIds[u]}|${micros[u]}>${Math.max(at, Math.min(expiresAt?.[u] ?? quoteEnd, quoteEnd))}`
          : `c|${orderIds[u]}|${micros[u]}>${at}`;
      const perKey: (string | number)[] = [];
      for (const w of windows)
        perKey.push(w.windowMs + 3_600_000, w.units.map((u) => `${pending(u)}>${member(w, u)}`).join(','));
      const keys = windows.map((w) => w.key);
      for (const b of plan) keys.push(b.ledger, b.until);
      const budgetArg = plan
        .map((b) => `${b.idx},${Math.max(0, Math.floor(b.ms))},${at - DAY_MS},${at}`)
        .join(';');
      // LIM-01: remember which email windows each order holds (before the commit: a failure here commits nothing)
      const emails = windows.filter((w) => w.kind === 'e');
      if (emails.length) {
        const m = getRedis().multi();
        orderIds.forEach((id, u) => {
          const ks = emails.filter((w) => w.units.includes(u)).map((w) => w.key);
          if (ks.length) m.set(orderEmailsKey(id), ks.join(' '), 'PX', 3 * DAY_MS);
        });
        await bounded(m.exec());
      }
      const r = await bounded(getRedis().eval(COMMIT, keys.length, ...keys, at - hold, budgetArg, ...perKey));
      done = true;
      if (Number(r) !== 1)
        throw new AppError('CONFLICT', 'This quote took too long to build. Please start again.');
    },
    async release() {
      if (done) return;
      done = true;
      const tx = getRedis().multi();
      for (const w of windows) for (const u of w.units) tx.zrem(w.key, pending(u));
      await tx.exec().catch((err) => {
        // the reservation then simply expires after the hold time
        logger.warn({ err: (err as Error).message }, 'fraud: velocity release failed');
      });
    },
  };
}

export type CardReservation = {
  buyer: string;
  ip: string | null;
  /** The organization the cards are ordered for (org quote, batch), or null for a retail checkout. */
  orgId?: string | null;
  /** One entry per card. */
  cards: readonly { micros: bigint; email: string }[];
};

/** True once a payment for one of the org's orders has landed (it then gets its full share of the org cap). */
export async function orgHasPaid(orgId: string): Promise<boolean> {
  return (await bounded(getRedis().exists(orgPaidKey(orgId)))) === 1;
}

/**
 * Reserves every card on the buyer wallet, the client network (and its IPv6 /48), the organization, each recipient
 * email, and the global unpaid-order caps with this client's share of each, in one atomic step. Throws VelocityRefused
 * (429, Retry-After) when a buyer-side window or the client's share would pass its limit, CapacityShed (503,
 * Retry-After) when a global cap is full, and a validation error when the request can never fit a share; nothing is
 * reserved then.
 */
export async function reserveCards(r: CardReservation): Promise<VelocityHold> {
  if (r.cards.length === 0) throw new Error('velocity: nothing to reserve');
  const micros = r.cards.map((c) => c.micros);
  const all = micros.map((_, i) => i);
  const lim = velocitySettings.limits();
  const shares = { ...configShares(), ...(lim.shares ?? {}) };
  const src = velocitySource(r.orgId);
  const day = { windowMs: DAY_MS, scope: '', onCommit: 'c' as const };
  const windows: Window[] = [
    {
      kind: 'w',
      key: velocityKey('w', r.buyer.toLowerCase()),
      cards: lim.wallet.cards,
      usd: lim.wallet.usd,
      units: all,
      windowMs: DAY_MS,
      // r2-money-01: an org's own quotes and batches ignore every other party's holds on the wallet
      scope: r.orgId ? src : '',
      onCommit: 'q',
    },
    {
      kind: 'i',
      key: velocityKey('i', ipWindowId(r.ip)),
      cards: lim.ip.cards,
      usd: lim.ip.usd,
      units: all,
      ...day,
    },
  ];
  const site = ip48WindowId(r.ip);
  if (site) {
    const x = lim.ip48Multiplier ?? config.IPV6_48_MULTIPLIER;
    windows.push({
      kind: 'i48',
      key: velocityKey('i48', site),
      cards: lim.ip.cards * x,
      usd: lim.ip.usd * BigInt(x),
      units: all,
      ...day,
    });
  }
  if (r.orgId)
    windows.push({
      kind: 'o',
      key: velocityKey('o', r.orgId),
      cards: lim.org.cards,
      usd: lim.org.usd,
      units: all,
      ...day,
    });
  const byEmail = new Map<string, number[]>();
  r.cards.forEach((c, i) => {
    const id = emailWindowId(c.email);
    byEmail.set(id, [...(byEmail.get(id) ?? []), i]);
  });
  // LIM-01: like the wallet window. An unpaid card holds the email only until its invoice expires (`q`), an org's own
  // routes ignore every other party's holds on it, and its payment commits the card for 24 h (countPaidCard)
  for (const [id, units] of byEmail)
    windows.push({
      kind: 'e',
      key: velocityKey('e', id),
      cards: lim.email.cards,
      usd: lim.email.usd,
      units,
      windowMs: DAY_MS,
      scope: r.orgId ? src : '',
      onCommit: 'q',
    });
  // r3-money-02: the unpaid-order caps, each client's share first (so a client past its share gets its own 429, not
  // everyone's 503); members leave at their invoice expiry
  const cap = { usd: null, units: all, windowMs: HOUR_MS, scope: '', onCommit: 'q' as const };
  let newOrg = false;
  if (r.orgId) {
    const orgCap = lim.unpaidPerHourOrg ?? config.UNPAID_ORDERS_PER_HOUR_ORG;
    newOrg = !(await orgHasPaid(r.orgId));
    windows.push({
      kind: 'go',
      key: velocityKey('go', r.orgId),
      cards: shareOf(orgCap, newOrg ? shares.newOrg : shares.org),
      ...cap,
    });
    if (newOrg)
      windows.push({
        kind: 'g',
        key: unpaidKey('orgnew'),
        cards: shareOf(orgCap, shares.newOrgPool),
        ...cap,
      });
    windows.push({ kind: 'g', key: unpaidKey('org'), cards: orgCap, ...cap });
  } else {
    const pubCap = lim.unpaidPerHour ?? config.UNPAID_ORDERS_PER_HOUR;
    windows.push({
      kind: 'gn',
      key: velocityKey('gn', ipWindowId(r.ip)),
      cards: shareOf(pubCap, shares.net),
      ...cap,
    });
    if (site)
      windows.push({
        kind: 'g48',
        key: velocityKey('g48', site),
        cards: shareOf(pubCap, shares.net48),
        ...cap,
      });
    windows.push({ kind: 'g', key: unpaidKey('pub'), cards: pubCap, ...cap });
  }
  // a request larger than a share or a cap can never fit: say so instead of a Retry-After that would never help
  const most = Math.min(...windows.filter((w) => w.kind.startsWith('g')).map((w) => w.cards));
  if (all.length > most)
    throw new AppError(
      'VALIDATION',
      `At most ${most} unpaid cards can be ordered at once${newOrg ? ' until this organization has a landed payment' : ''}. Order fewer cards at once.`,
    );
  const budgetMin = lim.walletHoldBudgetMin ?? config.VELOCITY_WALLET_HOLD_BUDGET_MIN;
  const emailMin = lim.emailHoldBudgetMin ?? config.VELOCITY_EMAIL_HOLD_BUDGET_MIN;
  const wKey = velocityKey('w', r.buyer.toLowerCase());
  const budgets: { kind: WindowKind; key: string; ledger: string; until: string; ms: number }[] = [
    {
      kind: 'w',
      key: wKey,
      ledger: holdBudgetKey(r.buyer),
      until: holdUntilKey(r.buyer),
      ms: budgetMin * 60_000,
    },
  ];
  // LIM-01: public holds on one email are bounded per 24 h (an org's holds are bounded by its own org windows)
  if (!r.orgId)
    for (const id of byEmail.keys())
      budgets.push({
        kind: 'e',
        key: velocityKey('e', id),
        ledger: emailHoldBudgetKey(id),
        until: emailHoldUntilKey(id),
        ms: emailMin * 60_000,
      });
  return reserve(windows, micros, 'cards', src, budgets);
}

/** Reserves one top-up quote on the buyer's and the network's daily top-up windows (each quote is a Relay call). */
export async function reserveTopup(r: {
  buyer: string;
  ip: string | null;
  micros: bigint;
}): Promise<VelocityHold> {
  const lim = velocitySettings.limits();
  const day = { usd: null, units: [0], windowMs: DAY_MS, scope: '', onCommit: 'c' as const };
  return reserve(
    [
      { kind: 'tw', key: velocityKey('tw', r.buyer.toLowerCase()), cards: lim.topupBuyer, ...day },
      { kind: 'ti', key: velocityKey('ti', ipWindowId(r.ip)), cards: lim.topupIp, ...day },
    ],
    [r.micros],
    'topup',
    'pub',
  );
}

export type PaymentCount = 'counted' | 'over_limit';

/**
 * A payment for `orderId` landed (r3-money-01). The card is committed to the order's BUYER wallet for 24 h, always: a
 * landed payment proves the buyer's own funds moved, and the transaction's sender (a bundler, a relayer, the checkout
 * contract) is never a key. Drops the order's quote hold and its places in the unpaid-order caps, and marks the org as
 * paid. `over_limit` when the wallet (or, LIM-01, a recipient email the order holds) already has its daily cards or USD
 * in paid cards: nothing is committed then and the caller holds the order for review (`owner`: the owner attached it
 * and already decided; the landed step then does not send it back). Idempotent per order (the first answer is kept for
 * two days). Throws (503) when Redis does not answer: the caller retries.
 */
export async function countPaidCard(p: {
  orderId: string;
  buyer: string;
  micros: bigint;
  orgId?: string | null;
  owner?: boolean;
}): Promise<PaymentCount> {
  const lim = velocitySettings.limits();
  const now = velocitySettings.now();
  const emailKeys = ((await bounded(getRedis().get(orderEmailsKey(p.orderId)))) ?? '')
    .split(' ')
    .filter((k) => k.startsWith('fraud:vel:e:'));
  const r = await bounded(
    getRedis().eval(
      PAY,
      6 + emailKeys.length,
      velocityKey('w', p.buyer.toLowerCase()),
      paidMarkerKey(p.orderId),
      orgPaidKey(p.orgId ?? '-'),
      unpaidKey('pub'),
      unpaidKey('org'),
      unpaidKey('orgnew'),
      ...emailKeys,
      p.orderId,
      p.micros.toString(),
      now,
      now - DAY_MS,
      lim.wallet.cards,
      lim.wallet.usd.toString(),
      DAY_MS + 3_600_000,
      2 * DAY_MS,
      p.owner ? '1' : '0',
      p.orgId ? '1' : '0',
      400 * DAY_MS,
      lim.email.cards,
      lim.email.usd.toString(),
    ),
  );
  return Number(r) === 2 ? 'over_limit' : 'counted';
}

/**
 * The first answer countPaidCard gave for this order: `counted`, `over` (past the wallet limit: review), `owner_over`
 * (past it, but the owner attached the payment), or null when it has not answered yet.
 */
export async function paymentCounted(orderId: string): Promise<'counted' | 'over' | 'owner_over' | null> {
  const v = await bounded(getRedis().get(paidMarkerKey(orderId)));
  return v === 'counted' || v === 'over' || v === 'owner_over' ? v : null;
}

/**
 * Cards and USD a window holds now (committed in the window plus live holds). For tests and ops. `scope` counts
 * committed members plus that source's holds only (what an org route sees); `committedOnly` counts paid cards on a
 * wallet window.
 */
export async function windowUsage(
  key: string,
  now = velocitySettings.now(),
  opts: { scope?: string; windowMs?: number; committedOnly?: boolean } = {},
): Promise<{ n: number; usd: bigint }> {
  const members = await getRedis().zrangebyscore(key, now - (opts.windowMs ?? DAY_MS), '+inf', 'WITHSCORES');
  const holdCut = now - velocitySettings.holdMs();
  let n = 0;
  let usd = 0n;
  for (let i = 0; i < members.length; i += 2) {
    const m = members[i] as string;
    const score = Number(members[i + 1]);
    const t = m.slice(0, 2);
    if (t === 'p|' && score < holdCut) continue;
    if (t === 'q|' && score < now) continue;
    if (t !== 'c|' && opts.committedOnly) continue;
    if (t !== 'c|' && opts.scope && m.split('|')[1] !== opts.scope) continue;
    n++;
    usd += BigInt(m.match(/(\d+)$/)?.[1] ?? '0');
  }
  return { n, usd };
}

/**
 * LIM-01: the cards an email window counts for a route: paid cards plus live holds; an org route (`orgId`) sees only
 * paid cards plus its own holds, never a stranger's public quotes.
 */
export async function emailCardsToday(email: string, orgId?: string | null): Promise<number> {
  const scope = orgId ? velocitySource(orgId) : undefined;
  return (
    await bounded(windowUsage(velocityKey('e', emailWindowId(email)), velocitySettings.now(), { scope }))
  ).n;
}

/** Quote-hold milliseconds a wallet has given out in the last 24 h (r3-money-04). For tests and ops. */
export async function holdBudgetUsed(wallet: string, now = velocitySettings.now()): Promise<number> {
  const members = await getRedis().zrangebyscore(holdBudgetKey(wallet), now - DAY_MS, '+inf');
  return members.reduce((s, m) => s + Number(m.match(/\|(\d+)$/)?.[1] ?? '0'), 0);
}

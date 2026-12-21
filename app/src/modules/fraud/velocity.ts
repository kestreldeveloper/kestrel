import { createHash, randomBytes } from 'node:crypto';
import { keccak256, toHex } from 'viem';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { ipBucket, ipBucket48 } from '../../lib/ratelimit';
import { getRedis } from '../../lib/redis';

// Velocity (spec section 7; review r1b area A, review r2). Every route that creates an order or a top-up RESERVES its
// cards and USD on every window it touches (buyer wallet, recipient email, client network and its IPv6 /48,
// organization, the global unpaid-order window) in ONE Lua script, BEFORE any Provider or Relay call. The script checks
// all windows and adds the reservation to all of them, or to none, so parallel requests can never pass a limit
// together. A reservation is committed when the order is built and released when the build fails before anything was
// created upstream; one that is neither (a build that died after the invoice, or a lost process) still counts until it
// expires `VELOCITY_HOLD_SEC` later.
//
// Each window is a sorted set. Members:
//   p|<src>|<reservation>|<unit>|<micros>  pending, scored by reservation time; counts for the hold time
//   q|<src>|<orderId>|<micros>             a built, unpaid order on its BUYER WALLET window, scored by the invoice
//                                          expiry (at most VELOCITY_WALLET_QUOTE_HOLD_MAX_SEC ahead); counts until then
//   c|<orderId>|<micros>                   committed, scored by commit time; counts for the window (24 h, 1 h for g)
// `src` is who reserved: `pub` (public routes) or `o.<orgId>` (an org quote or batch, behind a session).
//
// Review r2-money-01: the buyer wallet is only a claimed address (nothing proves the caller owns it), so a built but
// unpaid order holds the wallet only until its invoice expires (q), and the wallet's units are committed (c, 24 h)
// only when a payment from that wallet lands (countPaidCard, from the worker). Org quotes and batch pay count the
// wallet's committed units plus their own org's holds and ignore everyone else's, so no stranger can stop an org from
// paying. Every other window (network, /48, email, org, global) commits at build as before: re-quoting still costs.

const DAY_MS = 24 * 3_600_000;
const HOUR_MS = 3_600_000;
export type WindowKind = 'w' | 'e' | 'i' | 'i48' | 'o' | 'g' | 'tw' | 'ti';
export const velocityKey = (kind: WindowKind, id: string) => `fraud:vel:${kind}:${id}`;
/** The global unpaid-order windows: one for public quotes, a separate share for org quotes and batch rows. */
export const unpaidKey = (share: 'pub' | 'org') => velocityKey('g', share);
const paidMarkerKey = (orderId: string) => `fraud:vel:paid:${orderId}`;

export type VelocityLimits = {
  wallet: { cards: number; usd: bigint };
  ip: { cards: number; usd: bigint };
  email: { cards: number; usd: bigint };
  org: { cards: number; usd: bigint };
  topupBuyer: number;
  topupIp: number;
  /** The IPv6 /48 tier: this many times the network limits (absent: IPV6_48_MULTIPLIER). */
  ip48Multiplier?: number;
  /** Built, unpaid orders per rolling hour, public and org shares (absent: the config values). */
  unpaidPerHour?: number;
  unpaidPerHourOrg?: number;
};

/** Injectable for tests. `failOpen` is honoured only when NODE_ENV is test; production always fails closed. */
export const velocitySettings = {
  now: () => Date.now(),
  holdMs: (): number => config.VELOCITY_HOLD_SEC * 1000,
  /** The longest a built, unpaid order holds its buyer wallet (it ends at the invoice expiry when that is sooner). */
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
  }),
  /** Called with the number of units of every granted reservation (tests count them). */
  onGrant: (_units: number, _kind: 'cards' | 'topup'): void => undefined,
};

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
  /** What a commit turns the reservation into: committed (`c`) or a quote hold until the invoice expiry (`q`). */
  onCommit: 'c' | 'q';
};

/**
 * KEYS: the windows. ARGV: hold cutoff, now, reservation id, source, then per key: card limit, USD limit (-1 = none),
 * units as "idx:micros,idx:micros", window ms, scope. Returns {1} or {0, key index, 'cards' | 'usd', retry ms}.
 */
const RESERVE = `
local holdCut, now, rid, src = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3], ARGV[4]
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
  local n, usd, oldest = 0, 0, nil
  for j = 1, #all, 2 do
    local m, sc = all[j], tonumber(all[j + 1])
    local t = string.sub(m, 1, 2)
    if (t == 'p|' and sc < holdCut) or (t == 'q|' and sc < now) then
      redis.call('ZREM', k, m)
    elseif t == 'c|' or scope == '' or string.match(m, '^[pq]|([^|]+)|') == scope then
      n = n + 1
      usd = usd + (tonumber(string.match(m, '(%d+)$')) or 0)
      if oldest == nil or sc < oldest then oldest = sc end
    end
  end
  local retry = windowMs
  if oldest then retry = math.max(1000, oldest + windowMs - now) end
  if n + #units > cardLimit then return { 0, i, 'cards', math.floor(retry) } end
  if usdLimit >= 0 and usd + add > usdLimit then return { 0, i, 'usd', math.floor(retry) } end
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
 * KEYS: the windows. ARGV: hold cutoff, then per key: key TTL ms, "pending>member>score,...". Every pending member
 * must still be live, or nothing is committed (returns 0): a reservation that expired may have been counted out, and
 * committing it then could pass a limit.
 */
const COMMIT = `
local holdCut = tonumber(ARGV[1])
for i = 1, #KEYS do
  for p in string.gmatch(ARGV[1 + (i - 1) * 2 + 2], '([^,>]+)>[^,>]+>[^,]+') do
    local s = redis.call('ZSCORE', KEYS[i], p)
    if not s or tonumber(s) < holdCut then return 0 end
  end
end
for i = 1, #KEYS do
  for p, c, sc in string.gmatch(ARGV[1 + (i - 1) * 2 + 2], '([^,>]+)>([^,>]+)>([^,]+)') do
    redis.call('ZREM', KEYS[i], p)
    redis.call('ZADD', KEYS[i], sc, c)
  end
  redis.call('PEXPIRE', KEYS[i], ARGV[1 + (i - 1) * 2 + 1])
end
return 1
`;

/**
 * A payment landed (review r2-money-01). KEYS: 1 the buyer wallet's window (holds the order's quote hold), 2 the
 * paying wallet's window, 3 the order's marker, 4.. the global unpaid windows. ARGV: order id, micros, now, day cutoff,
 * card limit, USD limit (-1 = none), key TTL ms, marker TTL ms. Drops the order's quote hold and its unpaid-order
 * members, then commits one card to the paying wallet unless that would pass the wallet's limit on committed (paid)
 * cards. Idempotent: the marker keeps the first answer. Returns 1 counted, 2 over the limit (nothing committed).
 */
const PAY = `
local orderId, micros, now = ARGV[1], ARGV[2], tonumber(ARGV[3])
local prev = redis.call('GET', KEYS[3])
if prev == 'over' then return 2 end
if prev then return 1 end
for _, m in ipairs(redis.call('ZRANGE', KEYS[1], 0, -1)) do
  if string.sub(m, 1, 2) == 'q|' and string.find(m, '|' .. orderId .. '|', 1, true) then redis.call('ZREM', KEYS[1], m) end
end
for i = 4, #KEYS do redis.call('ZREM', KEYS[i], 'c|' .. orderId .. '|' .. micros) end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', '(' .. ARGV[4])
local n, usd = 0, 0
for _, m in ipairs(redis.call('ZRANGE', KEYS[2], 0, -1)) do
  if string.sub(m, 1, 2) == 'c|' then
    n = n + 1
    usd = usd + (tonumber(string.match(m, '(%d+)$')) or 0)
  end
end
local usdLimit = tonumber(ARGV[6])
if n + 1 > tonumber(ARGV[5]) or (usdLimit >= 0 and usd + tonumber(micros) > usdLimit) then
  redis.call('SET', KEYS[3], 'over', 'PX', ARGV[8])
  return 2
end
redis.call('ZADD', KEYS[2], now, 'c|' .. orderId .. '|' .. micros)
redis.call('PEXPIRE', KEYS[2], ARGV[7])
redis.call('SET', KEYS[3], 'counted', 'PX', ARGV[8])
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

export class VelocityRefused extends AppError {
  constructor(public readonly refusal: VelocityRefusal) {
    super(
      'RATE_LIMITED',
      refusal.startsWith('t')
        ? 'Daily top-up limit reached for this wallet or network. Try again tomorrow.'
        : 'Daily card limit reached for this wallet, email, network or organization. Try again tomorrow.',
    );
  }
}

/**
 * Review r2-money-02: the global cap on built, unpaid orders per hour is full. 503 with Retry-After, before any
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
   * One order id per card; `expiresAt` (ms, one per card) is each order's invoice expiry, which ends its hold on the
   * buyer wallet (absent: VELOCITY_WALLET_QUOTE_HOLD_MAX_SEC from now).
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
    if (w?.kind === 'g') {
      const retryAfterSec = Math.max(1, Math.ceil(Number(out[3] ?? 60_000) / 1000));
      logger.info({ shed: w.key, units: micros.length, retryAfterSec }, 'fraud: unpaid-order cap reached');
      throw new CapacityShed(retryAfterSec);
    }
    const refusal = `${w?.kind ?? 'w'}_${out[2] === 'usd' ? 'usd' : 'cards'}` as VelocityRefusal;
    logger.info({ refused: refusal, units: micros.length }, 'fraud: velocity limit');
    throw new VelocityRefused(refusal);
  }
  velocitySettings.onGrant(micros.length, kind);
  const pending = (u: number) => `p|${src}|${rid}|${u}|${micros[u]}`;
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
          ? `q|${src}|${orderIds[u]}|${micros[u]}>${Math.min(expiresAt?.[u] ?? quoteEnd, quoteEnd)}`
          : `c|${orderIds[u]}|${micros[u]}>${at}`;
      const perKey: (string | number)[] = [];
      for (const w of windows)
        perKey.push(w.windowMs + 3_600_000, w.units.map((u) => `${pending(u)}>${member(w, u)}`).join(','));
      const r = await bounded(
        getRedis().eval(COMMIT, windows.length, ...windows.map((w) => w.key), at - hold, ...perKey),
      );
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

/**
 * Reserves every card on the buyer wallet, the client network (and its IPv6 /48), the organization, each recipient
 * email and the global unpaid-order window, in one atomic step. Throws VelocityRefused (429) when a buyer-side window
 * would pass its limit and CapacityShed (503, Retry-After) when the unpaid-order cap is full; nothing is reserved then.
 */
export async function reserveCards(r: CardReservation): Promise<VelocityHold> {
  if (r.cards.length === 0) throw new Error('velocity: nothing to reserve');
  const micros = r.cards.map((c) => c.micros);
  const all = micros.map((_, i) => i);
  const lim = velocitySettings.limits();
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
  for (const [id, units] of byEmail)
    windows.push({
      kind: 'e',
      key: velocityKey('e', id),
      cards: lim.email.cards,
      usd: lim.email.usd,
      units,
      ...day,
    });
  // r2-money-02: the global cap on built, unpaid orders per hour (org routes have their own share)
  windows.push({
    kind: 'g',
    key: unpaidKey(r.orgId ? 'org' : 'pub'),
    cards: r.orgId
      ? (lim.unpaidPerHourOrg ?? config.UNPAID_ORDERS_PER_HOUR_ORG)
      : (lim.unpaidPerHour ?? config.UNPAID_ORDERS_PER_HOUR),
    usd: null,
    units: all,
    windowMs: HOUR_MS,
    scope: '',
    onCommit: 'c',
  });
  return reserve(windows, micros, 'cards', src);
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
 * Review r2-money-01: a payment for `orderId` landed from `payer` (the wallet that sent the deposit). Drops the order's
 * quote hold on the buyer wallet and its unpaid-order members, and commits the card to the PAYING wallet's window for
 * 24 h. `over_limit` when that wallet already has its daily cards or USD in committed (paid) cards: nothing is
 * committed then and the caller holds the order for review. Idempotent per order (the first answer is kept for two
 * days). Throws (503) when Redis does not answer: the caller retries.
 */
export async function countPaidCard(p: {
  orderId: string;
  buyer: string;
  payer: string;
  micros: bigint;
}): Promise<PaymentCount> {
  const lim = velocitySettings.limits();
  const now = velocitySettings.now();
  const r = await bounded(
    getRedis().eval(
      PAY,
      5,
      velocityKey('w', p.buyer.toLowerCase()),
      velocityKey('w', p.payer.toLowerCase()),
      paidMarkerKey(p.orderId),
      unpaidKey('pub'),
      unpaidKey('org'),
      p.orderId,
      p.micros.toString(),
      now,
      now - DAY_MS,
      lim.wallet.cards,
      lim.wallet.usd.toString(),
      DAY_MS + 3_600_000,
      2 * DAY_MS,
    ),
  );
  return Number(r) === 2 ? 'over_limit' : 'counted';
}

/** True once countPaidCard has answered for this order (either way). */
export async function paymentCounted(orderId: string): Promise<boolean> {
  return (await bounded(getRedis().exists(paidMarkerKey(orderId)))) === 1;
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

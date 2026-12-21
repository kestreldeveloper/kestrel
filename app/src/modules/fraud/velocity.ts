import { createHash, randomBytes } from 'node:crypto';
import { keccak256, toHex } from 'viem';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { ipBucket } from '../../lib/ratelimit';
import { getRedis } from '../../lib/redis';

// Velocity (spec section 7; review r1b area A). Every route that creates an order or a top-up RESERVES its cards and
// USD on every window it touches (buyer wallet, recipient email, client network, organization) in ONE Lua script,
// BEFORE any Provider or Relay call. The script checks all windows and adds the reservation to all of them, or to
// none, so parallel requests can never pass a limit together. A reservation is committed when the order is built and
// released when the build fails before anything was created upstream; one that is neither (a build that died after
// the invoice, or a lost process) still counts until it expires `VELOCITY_HOLD_SEC` later.
//
// Each window is a sorted set: committed members `c|<orderId>|<micros>` scored by commit time (count for 24 h),
// pending members `p|<reservation>|<unit>|<micros>` scored by reservation time (count for the hold time). An expired
// order still counts, so re-quoting cannot be used to get round the limits.

const DAY_MS = 24 * 3_600_000;
export type WindowKind = 'w' | 'e' | 'i' | 'o' | 'tw' | 'ti';
export const velocityKey = (kind: WindowKind, id: string) => `fraud:vel:${kind}:${id}`;

/** Injectable for tests. `failOpen` is honoured only when NODE_ENV is test; production always fails closed. */
export const velocitySettings = {
  now: () => Date.now(),
  holdMs: (): number => config.VELOCITY_HOLD_SEC * 1000,
  timeoutMs: 2_000,
  failOpen: false,
  /** The daily limits per window (config; tests lower them). */
  limits: () => ({
    wallet: { cards: config.VELOCITY_CARDS_PER_DAY, usd: config.VELOCITY_USD_PER_DAY },
    ip: { cards: config.VELOCITY_CARDS_PER_IP_DAY, usd: config.VELOCITY_USD_PER_IP_DAY },
    email: { cards: config.VELOCITY_CARDS_PER_EMAIL_DAY, usd: config.VELOCITY_USD_PER_EMAIL_DAY },
    org: { cards: config.VELOCITY_CARDS_PER_ORG_DAY, usd: config.VELOCITY_USD_PER_ORG_DAY },
    topupBuyer: config.TOPUP_QUOTES_PER_BUYER_DAY,
    topupIp: config.TOPUP_QUOTES_PER_IP_DAY,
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
/** One network: the IPv4 address or the IPv6 /64, hashed (the raw address is never stored). */
export const ipWindowId = (ip: string | null) =>
  createHash('sha256')
    .update(`kestrel-velocity:${ipBucket(ip || 'unknown')}`)
    .digest('hex')
    .slice(0, 40);

type Window = { kind: WindowKind; key: string; cards: number; usd: bigint | null; units: number[] };

/**
 * KEYS: the windows. ARGV: day cutoff, hold cutoff, now, reservation id, key TTL ms, then per key: card limit, USD
 * limit (-1 = none), units as "idx:micros,idx:micros". Returns {1} or {0, key index, 'cards' | 'usd'}.
 */
const RESERVE = `
local dayCut, holdCut, now, rid, ttl = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
local plan = {}
for i = 1, #KEYS do
  local k = KEYS[i]
  local cardLimit = tonumber(ARGV[5 + (i - 1) * 3 + 1])
  local usdLimit = tonumber(ARGV[5 + (i - 1) * 3 + 2])
  local units = {}
  local add = 0
  for idx, micros in string.gmatch(ARGV[5 + (i - 1) * 3 + 3], '(%d+):(%d+)') do
    units[#units + 1] = { idx, micros }
    add = add + tonumber(micros)
  end
  redis.call('ZREMRANGEBYSCORE', k, '-inf', '(' .. dayCut)
  for _, m in ipairs(redis.call('ZRANGEBYSCORE', k, '-inf', '(' .. holdCut)) do
    if string.sub(m, 1, 2) == 'p|' then redis.call('ZREM', k, m) end
  end
  local all = redis.call('ZRANGE', k, 0, -1)
  local usd = 0
  for _, m in ipairs(all) do
    local v = string.match(m, '(%d+)$')
    if v then usd = usd + tonumber(v) end
  end
  if #all + #units > cardLimit then return { 0, i, 'cards' } end
  if usdLimit >= 0 and usd + add > usdLimit then return { 0, i, 'usd' } end
  plan[i] = units
end
for i = 1, #KEYS do
  for _, u in ipairs(plan[i]) do
    redis.call('ZADD', KEYS[i], now, 'p|' .. rid .. '|' .. u[1] .. '|' .. u[2])
  end
  redis.call('PEXPIRE', KEYS[i], ttl)
end
return { 1 }
`;

/**
 * KEYS: the windows. ARGV: hold cutoff, now, key TTL ms, then per key "pending>committed,pending>committed". Every
 * pending member must still be live, or nothing is committed (returns 0): a reservation that expired may have been
 * counted out, and committing it then could pass a limit.
 */
const COMMIT = `
local holdCut, now, ttl = tonumber(ARGV[1]), ARGV[2], ARGV[3]
for i = 1, #KEYS do
  for p in string.gmatch(ARGV[3 + i], '([^,>]+)>[^,]+') do
    local s = redis.call('ZSCORE', KEYS[i], p)
    if not s or tonumber(s) < holdCut then return 0 end
  end
end
for i = 1, #KEYS do
  for p, c in string.gmatch(ARGV[3 + i], '([^,>]+)>([^,]+)') do
    redis.call('ZREM', KEYS[i], p)
    redis.call('ZADD', KEYS[i], now, c)
  end
  redis.call('PEXPIRE', KEYS[i], ttl)
end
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

/** A granted reservation. Commit once with one order id per card, or release; both are safe to call once. */
export type VelocityHold = {
  readonly id: string;
  readonly units: number;
  commit(orderIds: readonly string[]): Promise<void>;
  release(): Promise<void>;
};

const OPEN_HOLD = (units: number): VelocityHold => ({
  id: 'open',
  units,
  commit: async () => undefined,
  release: async () => undefined,
});

async function reserve(windows: Window[], micros: bigint[], kind: 'cards' | 'topup'): Promise<VelocityHold> {
  const now = velocitySettings.now();
  const hold = velocitySettings.holdMs();
  const rid = randomBytes(12).toString('hex');
  const ttl = DAY_MS + 60_000;
  const args: (string | number)[] = [now - DAY_MS, now - hold, now, rid, ttl];
  for (const w of windows)
    args.push(
      w.cards,
      w.usd === null ? -1 : w.usd.toString(),
      w.units.map((u) => `${u}:${micros[u]}`).join(','),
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
  const out = res as [number, number?, string?];
  if (out[0] !== 1) {
    const w = windows[(out[1] ?? 1) - 1];
    const refusal = `${w?.kind ?? 'w'}_${out[2] === 'usd' ? 'usd' : 'cards'}` as VelocityRefusal;
    logger.info({ refused: refusal, units: micros.length }, 'fraud: velocity limit');
    throw new VelocityRefused(refusal);
  }
  velocitySettings.onGrant(micros.length, kind);
  const pending = (u: number) => `p|${rid}|${u}|${micros[u]}`;
  let done = false;
  return {
    id: rid,
    units: micros.length,
    async commit(orderIds) {
      if (done) return;
      if (orderIds.length !== micros.length) throw new Error('velocity commit: one order id per card');
      const r = await bounded(
        getRedis().eval(
          COMMIT,
          windows.length,
          ...windows.map((w) => w.key),
          velocitySettings.now() - hold,
          velocitySettings.now(),
          ttl,
          ...windows.map((w) => w.units.map((u) => `${pending(u)}>c|${orderIds[u]}|${micros[u]}`).join(',')),
        ),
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
 * Reserves every card on the buyer wallet, the client network, the organization and each recipient email, in one
 * atomic step. Throws VelocityRefused (429) when any window would pass its limit; nothing is reserved then.
 */
export async function reserveCards(r: CardReservation): Promise<VelocityHold> {
  if (r.cards.length === 0) throw new Error('velocity: nothing to reserve');
  const micros = r.cards.map((c) => c.micros);
  const all = micros.map((_, i) => i);
  const lim = velocitySettings.limits();
  const windows: Window[] = [
    {
      kind: 'w',
      key: velocityKey('w', r.buyer.toLowerCase()),
      cards: lim.wallet.cards,
      usd: lim.wallet.usd,
      units: all,
    },
    {
      kind: 'i',
      key: velocityKey('i', ipWindowId(r.ip)),
      cards: lim.ip.cards,
      usd: lim.ip.usd,
      units: all,
    },
  ];
  if (r.orgId)
    windows.push({
      kind: 'o',
      key: velocityKey('o', r.orgId),
      cards: lim.org.cards,
      usd: lim.org.usd,
      units: all,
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
    });
  return reserve(windows, micros, 'cards');
}

/** Reserves one top-up quote on the buyer's and the network's daily top-up windows (each quote is a Relay call). */
export async function reserveTopup(r: {
  buyer: string;
  ip: string | null;
  micros: bigint;
}): Promise<VelocityHold> {
  const lim = velocitySettings.limits();
  return reserve(
    [
      {
        kind: 'tw',
        key: velocityKey('tw', r.buyer.toLowerCase()),
        cards: lim.topupBuyer,
        usd: null,
        units: [0],
      },
      {
        kind: 'ti',
        key: velocityKey('ti', ipWindowId(r.ip)),
        cards: lim.topupIp,
        usd: null,
        units: [0],
      },
    ],
    [r.micros],
    'topup',
  );
}

/** Cards and USD a window holds now (committed in the last 24 h plus live reservations). For tests and ops. */
export async function windowUsage(
  key: string,
  now = velocitySettings.now(),
): Promise<{ n: number; usd: bigint }> {
  const members = await getRedis().zrangebyscore(key, now - DAY_MS, '+inf', 'WITHSCORES');
  const holdCut = now - velocitySettings.holdMs();
  let n = 0;
  let usd = 0n;
  for (let i = 0; i < members.length; i += 2) {
    const m = members[i] as string;
    if (m.startsWith('p|') && Number(members[i + 1]) < holdCut) continue;
    n++;
    usd += BigInt(m.match(/(\d+)$/)?.[1] ?? '0');
  }
  return { n, usd };
}

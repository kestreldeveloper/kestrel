import { createHash } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { getConnInfo } from 'hono/bun';
import { config } from '../config';
import { AppError } from './errors';
import type { Env } from './http';
import { getRedis } from './redis';
import { isOrderCreating } from './windDown';

export type RateLimitOptions = {
  /** Bucket key (without prefix). Return an empty string to skip limiting. */
  key: (c: Context<Env>) => string;
  points: number;
  windowSec: number;
  /** Namespace so different limiters never share counters. */
  name?: string;
};

/** `failOpen` is honoured only when NODE_ENV is test: production always refuses when the counter store fails. */
export const rateLimitSettings = {
  timeoutMs: 2_000,
  failOpen: false,
  /** Requests per minute to the order-creating routes per client network (IPv4 address or IPv6 /64). */
  orderRoutesPerIpMin: (): number => config.QUOTE_RATE_PER_IP_MIN,
  /** Requests per minute to the order-creating routes per organization. */
  orderRoutesPerOrgMin: (): number => config.QUOTE_RATE_PER_ORG_MIN,
  /** The IPv6 /48 tier: this many times the /64 limits (r2-money-02). */
  ipv6Site48Multiplier: (): number => config.IPV6_48_MULTIPLIER,
};

/**
 * BACKLOG 89: an unreachable Redis queues commands forever (maxRetriesPerRequest: null), which hung every request.
 * The counter is bounded; when Redis does not answer in time the request is refused with 503 (fail closed: no
 * request goes unlimited).
 */
async function bounded<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('rate limit store timeout')), rateLimitSettings.timeoutMs);
  });
  try {
    return await Promise.race([p, timeout]);
  } catch {
    throw new AppError('UPSTREAM_UNAVAILABLE', 'The service is busy. Please try again shortly.', 503);
  } finally {
    clearTimeout(timer);
  }
}

/** Fixed-window counter: INCR + EXPIRE in a MULTI. Returns the count and seconds until reset. */
export async function hit(key: string, windowSec: number): Promise<{ count: number; retryAfter: number }> {
  const redis = getRedis();
  const redisKey = `rl:${key}`;
  const res = await bounded(
    redis.multi().incr(redisKey).expire(redisKey, windowSec, 'NX').ttl(redisKey).exec(),
  );
  const count = Number(res?.[0]?.[1] ?? 0);
  const ttl = Number(res?.[2]?.[1] ?? windowSec);
  return { count, retryAfter: ttl > 0 ? ttl : windowSec };
}

/**
 * Sliding-window log (audit LIM-02 / L-2): a sorted set of the accepted hits' times; a hit is refused while `points`
 * hits sit in the last `windowSec`, and refused hits are not recorded. Retry-After is when the oldest counted hit
 * leaves. Used for every window of an hour or more, where a fixed bucket would allow twice the limit at its edge.
 */
const SLIDE = `
local k, now, win, points, id = KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), ARGV[4]
redis.call('ZREMRANGEBYSCORE', k, '-inf', now - win)
local n = redis.call('ZCARD', k)
if n >= points then
  local first = redis.call('ZRANGE', k, n - points, n - points, 'WITHSCORES')
  return { n + 1, math.ceil((tonumber(first[2]) + win - now) / 1000) }
end
redis.call('ZADD', k, now, id)
redis.call('PEXPIRE', k, win)
return { n + 1, 0 }
`;

export const rateLimitClock = { now: () => Date.now() };

export async function slidingHit(
  key: string,
  windowSec: number,
  points: number,
): Promise<{ count: number; retryAfter: number }> {
  const now = rateLimitClock.now();
  const id = `${now}:${Math.random().toString(36).slice(2)}`;
  const res = (await bounded(
    getRedis().eval(SLIDE, 1, `rl:s:${key}`, now, windowSec * 1000, points, id),
  )) as [number, number];
  return { count: Number(res[0]), retryAfter: Math.max(1, Number(res[1]) || windowSec) };
}

export function rateLimit(opts: RateLimitOptions): MiddlewareHandler<Env> {
  const name = opts.name ?? `${opts.points}/${opts.windowSec}`;
  return async (c, next) => {
    const id = opts.key(c);
    if (id) {
      const { count, retryAfter } = await hit(`${name}:${id}`, opts.windowSec);
      if (count > opts.points) {
        c.header('retry-after', String(retryAfter));
        throw new AppError('RATE_LIMITED', 'Too many requests. Please slow down.');
      }
    }
    await next();
  };
}

/** Loopback only: the proxy in front of the API is Caddy on the same host (F11). A private range is another host. */
export function isLoopbackPeer(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/i, '');
  return ip === '::1' || /^127\./.test(v4);
}

export const proxySettings = { trust: config.TRUST_PROXY };

/**
 * The client's IP. F11/F24: a proxy header is only believed from a loopback peer (Caddy on this host, which replaces
 * any client-sent X-Forwarded-For with the address it saw and strips CF-Connecting-IP and True-Client-IP), and only
 * X-Forwarded-For, its last hop (the one our proxy wrote). CF-Connecting-IP and True-Client-IP are never read: no
 * Cloudflare sits in front of the API (DNS only), so any value in them is the client's own. Without a socket address
 * (tests calling the app directly) there is no peer to distrust.
 */
export function clientIp(c: Context): string {
  let peer: string | undefined;
  try {
    peer = getConnInfo(c).remote.address;
  } catch {
    peer = undefined;
  }
  return clientIpFrom(c, peer);
}

/** clientIp with the socket peer already known (the geofence passes its own). */
export function clientIpFrom(c: Pick<Context, 'req'>, peer: string | undefined): string {
  if (proxySettings.trust && (!peer || isLoopbackPeer(peer))) {
    const xff = c.req.header('x-forwarded-for')?.split(',').pop()?.trim();
    if (xff) return xff;
  }
  return peer ?? 'unknown';
}

/** The eight 16-bit groups of an IPv6 address (zone dropped), lowercased and zero-padded. */
function v6Groups(ip: string): string[] {
  const [head = '', tail] = ip.toLowerCase().split('%')[0]?.split('::') ?? [];
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  return [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back].map((g) =>
    g.padStart(4, '0'),
  );
}

const isV6 = (ip: string) => ip.includes(':') && !ip.toLowerCase().startsWith('::ffff:');

/**
 * What one client counts as for a limit: the address, or the /64 for IPv6. A single home connection gets a whole /64,
 * so limiting by full address would give it endless buckets.
 */
export function ipBucket(ip: string): string {
  if (!isV6(ip)) return ip.replace(/^::ffff:/i, '');
  return `${v6Groups(ip).slice(0, 4).join(':')}::/64`;
}

/**
 * Review r2-money-02: the looser second tier, the IPv6 /48 (one site; a cheap host or tunnel broker routes a whole
 * /48, i.e. 65,536 /64s). Null for IPv4 (and IPv4-mapped IPv6): IPv4 keeps the one tier.
 */
export function ipBucket48(ip: string): string | null {
  if (!isV6(ip)) return null;
  return `${v6Groups(ip).slice(0, 3).join(':')}::/48`;
}

/**
 * sha256 of the network with a fixed domain tag. The raw IP is never stored. Audit LIM-02 / L-2: the salt used to be
 * the UTC date, which handed every network a fresh, empty bucket at 00:00 UTC (twice the daily limit within a minute);
 * the key is now stable, and day-long limits are sliding windows (`slidingHit`).
 */
export function hashIp(ip: string): string {
  return createHash('sha256').update(`kestrel-ratelimit:${ip}`).digest('hex');
}

export const ipKey = (c: Context<Env>): string => hashIp(ipBucket(clientIp(c)));

/**
 * Audit MON-L3: the payment hint source of a client network (its hashed bucket, as for limits); '' when unknown. The
 * quote stores it on the order and POST .../submitted tags hints with it, so the two compare equal.
 */
export const hintSource = (ip: string | null | undefined): string => (ip ? hashIp(ipBucket(ip)) : '');

/** One limit check with points chosen per request (an API key's own limit). Throws RATE_LIMITED past `points`. */
export async function enforceLimit(
  c: Pick<Context, 'header'>,
  name: string,
  id: string,
  points: number,
  windowSec: number,
): Promise<void> {
  let counted: { count: number; retryAfter: number };
  try {
    counted =
      windowSec >= 3_600
        ? await slidingHit(`${name}:${id}`, windowSec, points)
        : await hit(`${name}:${id}`, windowSec);
  } catch (err) {
    if (rateLimitSettings.failOpen && config.NODE_ENV === 'test') return;
    throw err;
  }
  const { count, retryAfter } = counted;
  if (count > points) {
    c.header('retry-after', String(retryAfter));
    throw new AppError('RATE_LIMITED', 'Too many requests. Please slow down.');
  }
}

/**
 * Review r1b area A (API-1): every order-creating POST (public, org and top-up quotes, batch upload, approval and
 * pay) is limited per client network before its handler runs, so no client can spend the Provider or Relay budget
 * in a burst. IPv6 has two tiers: the /64 and, at `IPV6_48_MULTIPLIER` times the limit, the /48 it sits in. 429 with Retry-After past the limit; 503 when the counter store does not answer (fail closed).
 */
export const orderRoutesLimit = (): MiddlewareHandler<Env> => async (c, next) => {
  if (isOrderCreating(c.req.method, c.req.path)) {
    const ip = clientIp(c);
    const perMin = rateLimitSettings.orderRoutesPerIpMin();
    await enforceLimit(c, 'order-ip', hashIp(ipBucket(ip)), perMin, 60);
    // r2-money-02: every /64 of one /48 shares a second, looser bucket (IPv6 only)
    const site = ipBucket48(ip);
    if (site)
      await enforceLimit(
        c,
        'order-ip48',
        hashIp(site),
        perMin * rateLimitSettings.ipv6Site48Multiplier(),
        60,
      );
  }
  await next();
};

/**
 * One limit per client network with the IPv6 /48 tier: `perWindow` per IPv4 address or IPv6 /64, and `per48` per /48
 * (IPv6 only). 429 with Retry-After past either; 503 when the counter store does not answer.
 */
export async function enforceNetworkLimit(
  c: Pick<Context, 'header'>,
  name: string,
  ip: string,
  perWindow: number,
  per48: number,
  windowSec: number,
): Promise<void> {
  await enforceLimit(c, name, hashIp(ipBucket(ip)), perWindow, windowSec);
  const site = ipBucket48(ip);
  if (site) await enforceLimit(c, `${name}48`, hashIp(site), per48, windowSec);
}

/** Review r3-money-05: GET /v1/catalog per client network (each miss of the cache can be a Provider call). */
export const catalogLimit = (c: Context<Env>) => {
  const per = config.CATALOG_RATE_PER_IP_MIN;
  return enforceNetworkLimit(
    c,
    'catalog-ip',
    clientIp(c),
    per,
    per * rateLimitSettings.ipv6Site48Multiplier(),
    60,
  );
};

/** GET /v1/receipts/{orderId}/proof per client network (each request rebuilds one hour's tree from the database). */
export const receiptProofLimit = (c: Context<Env>) => {
  const per = config.RECEIPT_PROOF_RATE_PER_IP_MIN;
  return enforceNetworkLimit(
    c,
    'receipt-proof-ip',
    clientIp(c),
    per,
    per * rateLimitSettings.ipv6Site48Multiplier(),
    60,
  );
};

/**
 * Review r3-money-02: self-serve org creation (POST /v1/orgs) per rolling day per client network and per IPv6 /48, so
 * throwaway orgs for the new-org pool cost one network each a few times a day.
 */
export const orgCreateLimit = (c: Context<Env>) =>
  enforceNetworkLimit(
    c,
    'org-create',
    clientIp(c),
    config.ORG_CREATE_PER_IP_DAY,
    config.ORG_CREATE_PER_48_DAY,
    86_400,
  );

/** The per-organization half of the same limit, called by the org routes once the org is known. */
export const enforceOrgOrderLimit = (c: Pick<Context, 'header'>, orgId: string) =>
  enforceLimit(c, 'order-org', orgId, rateLimitSettings.orderRoutesPerOrgMin(), 60);

import { AsyncLocalStorage } from 'node:async_hooks';
import { getRedis } from './redis';

// Upstream budgets split by lane (security review r1b, area B). Every call to a metered upstream (the card Provider,
// Relay) takes one permit from a 60 s sliding window in Redis. The lane is the kind of work that makes the call:
//   fulfil  money jobs: advancing paid orders, issuing cards, Provider events, settlement (the `money` queue)
//   topups  the top-up status poller (the `topups` queue); it also has its own per-minute cap
//   expiry  the invoice-state read that expires an order nobody paid (review r2-money-02): never `fulfil`, so junk
//           orders expiring cannot take the calls a paid order needs; it has its own per-minute cap
//   public  everything else, above all public quotes (the default outside a job)
// Fulfilment may use the whole budget. Every other lane stops at the budget minus the fulfilment reserve, so no amount
// of public load can take the calls a paid order needs. A lane may also have a floor (review r3-money-03: the expiry
// lane's): every OTHER non-fulfil lane stops that much lower, so public quotes can never take the floor's calls.

export type Lane = 'fulfil' | 'public' | 'topups' | 'expiry';

const lanes = new AsyncLocalStorage<Lane>();
const clients = new AsyncLocalStorage<string>();

/**
 * Runs `fn` on behalf of one client (audit LIM-03): the hashed network of an HTTP request (app.ts). A `public` call
 * inside it also takes a permit from that client's own share of the public lane, so one client cannot spend the whole
 * public budget and lock every other client out of quotes.
 */
export function runAsClient<T>(client: string, fn: () => T): T {
  return clients.run(client, fn);
}

/** The client of the request running now, or null outside a request (jobs). */
export function currentClient(): string | null {
  return clients.getStore() ?? null;
}

/** Runs `fn` with every upstream call inside it counted against `lane`. */
export function runInLane<T>(lane: Lane, fn: () => T): T {
  return lanes.run(lane, fn);
}

/** The lane of the code running now: `public` outside any job. */
export function currentLane(): Lane {
  return lanes.getStore() ?? 'public';
}

const permitScript = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
for i = 1, #KEYS do redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', now - 60000) end
for i = 1, #KEYS do
  if redis.call('ZCARD', KEYS[i]) >= tonumber(ARGV[i + 1]) then return 0 end
end
for i = 1, #KEYS do
  redis.call('ZADD', KEYS[i], now, ARGV[1])
  redis.call('PEXPIRE', KEYS[i], 61000)
end
return 1`;

/**
 * One permit from every window in `windows` (all or nothing): each is a Redis key and the most calls it allows per
 * rolling minute. Returns false when any window is full. Redis errors propagate (callers fail closed).
 */
export async function takePermit(windows: { key: string; cap: number }[]): Promise<boolean> {
  if (windows.some((w) => w.cap <= 0)) return false;
  const r = await getRedis().eval(
    permitScript,
    windows.length,
    ...windows.map((w) => w.key),
    crypto.randomUUID(),
    ...windows.map((w) => String(Math.floor(w.cap))),
  );
  return r === 1;
}

/**
 * The windows a call in `lane` must fit: the service's whole budget for fulfilment, the budget minus the reserve (and
 * minus the floors of the other lanes) for any other lane, plus the lane's own cap when it has one.
 */
export function laneWindows(
  service: string,
  lane: Lane,
  b: {
    perMin: number;
    fulfilReserve: number;
    laneCaps?: Partial<Record<Lane, number>>;
    laneFloors?: Partial<Record<Lane, number>>;
    /** LIM-03: percent of the `public` lane's ceiling one client (currentClient) may use per minute (at least 1). */
    publicClientPct?: number;
  },
  client: string | null = currentClient(),
): { key: string; cap: number }[] {
  const global = `${service}:budget`;
  if (lane === 'fulfil') return [{ key: global, cap: b.perMin }];
  let floors = 0;
  for (const [l, f] of Object.entries(b.laneFloors ?? {})) if (l !== lane) floors += Math.max(0, f ?? 0);
  const out = [{ key: global, cap: b.perMin - Math.max(0, b.fulfilReserve) - floors }];
  const own = b.laneCaps?.[lane];
  if (own !== undefined) out.push({ key: `${service}:budget:${lane}`, cap: own });
  if (lane === 'public' && client && b.publicClientPct !== undefined) {
    const ceiling = Math.max(0, out[0]?.cap ?? 0);
    out.push({
      key: `${service}:budget:public:client:${client}`,
      cap: Math.max(1, Math.floor((ceiling * b.publicClientPct) / 100)),
    });
  }
  return out;
}

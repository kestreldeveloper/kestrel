import { config } from '../../config';
import { getRedis } from '../../lib/redis';
import { laneWindows, runInLane, takePermit } from '../../lib/upstream';
import type { Topup } from '../checkout/topup';
import { relayBudget } from '../relay/client';
import { orderDeps, orderSettings } from './advance';

// Top-up status poller (spec section 3, pay from another chain). A top-up moves the buyer's own stablecoins into
// USDG in the buyer's own account through one Relay request; Kestrel holds nothing, so there is no order row. This
// only reads the Relay status, keeps it beside the top-up, and raises a critical alert when a route that has seen
// the deposit is stuck past the grace time. The top-up record itself (checkout:topup:<id>) is never changed.

export type TopupState =
  | 'waiting'
  | 'pending'
  | 'success'
  | 'refund'
  | 'failure'
  | 'unknown'
  | 'stuck'
  | 'abandoned';
export type TopupStatus = { state: TopupState; checkedAt: number; firstPendingAt: number | null };

const TERMINAL: ReadonlySet<TopupState> = new Set(['success', 'refund', 'failure', 'abandoned']);
/** A top-up nobody paid is dropped from polling after this long. */
export const ABANDON_AFTER_MS = 2 * 3600_000;
const STATUS_TTL_SEC = 3 * 24 * 3600;
const statusKey = (id: string) => `kestrel:topup-status:${id}`;

export async function getTopupStatus(topupId: string): Promise<TopupStatus | null> {
  const raw = await getRedis().get(statusKey(topupId));
  return raw ? (JSON.parse(raw) as TopupStatus) : null;
}

export async function pollTopup(topup: Topup): Promise<TopupStatus> {
  const redis = getRedis();
  const prior = await getTopupStatus(topup.topupId);
  if (prior && TERMINAL.has(prior.state)) return prior;
  const now = orderDeps.now();
  const relay = await orderDeps.relayStatus(topup.relayRequestId);
  let state: TopupState = relay;
  let firstPendingAt = prior?.firstPendingAt ?? null;
  if (relay === 'pending') firstPendingAt ??= now;
  if (
    relay === 'pending' &&
    firstPendingAt !== null &&
    now - firstPendingAt > orderSettings.stuckSec * 1000
  ) {
    state = 'stuck';
    await orderDeps.alert(
      `topup-stuck:${topup.topupId}`,
      'critical',
      'Top-up route stuck: do not pay again.',
      {
        topupId: topup.topupId,
        relayRequestId: topup.relayRequestId,
      },
    );
  }
  if (
    (relay === 'waiting' || relay === 'unknown') &&
    firstPendingAt === null &&
    now - topup.createdAt > ABANDON_AFTER_MS
  )
    state = 'abandoned';
  const status: TopupStatus = { state, checkedAt: now, firstPendingAt };
  await redis.set(statusKey(topup.topupId), JSON.stringify(status), 'EX', STATUS_TTL_SEC);
  return status;
}

// Scheduling (security review r1b-ops-06, r1b-money-05). Every live top-up sits in a sorted set scored by its next
// check time; a run reads only the due ones, oldest due first, so finished ones cost nothing and none is starved. New
// records are found by a SCAN that resumes where the last run stopped. Each status read takes one permit from the
// top-ups Relay cap (TOPUP_RELAY_CALLS_PER_MIN, inside the non-reserved part of the Relay budget); when the cap or
// the run's time budget is spent the run stops and the rest stay due. A check backs off with the top-up's age.

const DUE = 'kestrel:topups:due';
const DONE = 'kestrel:topups:done';
const CURSOR = 'kestrel:topups:scan-cursor';
const topupKey = (id: string) => `checkout:topup:${id}`;
const TOPUP_KEY = /^checkout:topup:(top_.+)$/;

/** Injectable (config.ts keys TOPUP_*). */
export const topupSettings = {
  relayCallsPerMin: () => relayBudget.topupsPerMin(),
  tickBudgetMs: () => config.TOPUP_TICK_BUDGET_MS,
  /** SCAN calls per run (COUNT 500 each) when looking for new top-up records. */
  scanCalls: 20,
  /** A due check later than this many poll intervals raises the backlog warning. */
  backlogTicks: 4,
};

/** When the next status read of a top-up is due, after this one. */
export function nextCheckDelayMs(status: TopupStatus, topup: Pick<Topup, 'createdAt'>): number {
  if (status.state === 'pending') return 30_000;
  if (status.state === 'stuck') return 300_000;
  const age = status.checkedAt - topup.createdAt;
  if (age < 10 * 60_000) return 15_000;
  if (age < 30 * 60_000) return 60_000;
  return 300_000;
}

// adds each id to the due set (due now) unless it is already there or already finished
const discoverScript = `
local n = 0
for i = 2, #ARGV do
  if not redis.call('ZSCORE', KEYS[2], ARGV[i]) then
    n = n + redis.call('ZADD', KEYS[1], 'NX', ARGV[1], ARGV[i])
  end
end
return n`;

/** Puts a new top-up in the schedule at once (the poller also finds records by itself, a little later). */
export async function trackTopup(topupId: string, at = orderDeps.now()): Promise<void> {
  await getRedis().eval(discoverScript, 2, DUE, DONE, String(at), topupId);
}

async function discover(now: number, deadline: number): Promise<void> {
  const redis = getRedis();
  let cursor = (await redis.get(CURSOR)) ?? '0';
  for (let i = 0; i < topupSettings.scanCalls && Date.now() < deadline; i++) {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'checkout:topup:top_*', 'COUNT', 500);
    cursor = next;
    const ids = keys.map((k) => TOPUP_KEY.exec(k)?.[1]).filter((x): x is string => !!x);
    if (ids.length) await redis.eval(discoverScript, 2, DUE, DONE, String(now), ...ids);
    if (cursor === '0') break;
  }
  await redis.set(CURSOR, cursor);
}

async function finish(topup: Pick<Topup, 'topupId' | 'createdAt'>): Promise<void> {
  const redis = getRedis();
  await redis.zrem(DUE, topup.topupId);
  // remembered until the record itself has expired, so the SCAN does not put it back
  await redis.zadd(DONE, String(topup.createdAt + STATUS_TTL_SEC * 1000 + 3600_000), topup.topupId);
}

/**
 * One poll run: finds new top-up records, then reads the status of every due one (oldest due first) until none is
 * due, the top-ups Relay cap refuses, or the run's time budget is spent. Returns how many statuses were read.
 */
export async function pollTopups(): Promise<number> {
  const redis = getRedis();
  const now = orderDeps.now();
  const deadline = Date.now() + topupSettings.tickBudgetMs();
  await discover(now, deadline);
  await redis.zremrangebyscore(DONE, '-inf', String(now));
  let n = 0;
  let capped = false;
  outer: while (Date.now() < deadline) {
    const ids = await redis.zrangebyscore(DUE, '-inf', String(now), 'LIMIT', 0, 50);
    if (!ids.length) break;
    for (const id of ids) {
      if (Date.now() >= deadline) break outer;
      const raw = await redis.get(topupKey(id));
      if (!raw) {
        await redis.zrem(DUE, id); // the record expired
        continue;
      }
      const topup = JSON.parse(raw) as Topup;
      const prior = await getTopupStatus(id);
      if (prior && TERMINAL.has(prior.state)) {
        await finish(topup);
        continue;
      }
      const permit = await takePermit(
        laneWindows('relay', 'topups', {
          perMin: relayBudget.perMin(),
          fulfilReserve: relayBudget.fulfilReserve(),
          laneCaps: { topups: topupSettings.relayCallsPerMin() },
        }),
      );
      if (!permit) {
        capped = true;
        break outer;
      }
      const status = await runInLane('topups', () => pollTopup(topup));
      n++;
      if (TERMINAL.has(status.state)) await finish(topup);
      else await redis.zadd(DUE, String(orderDeps.now() + nextCheckDelayMs(status, topup)), id);
    }
  }
  const late = await redis.zcount(
    DUE,
    '-inf',
    String(now - topupSettings.backlogTicks * orderSettings.topupsEveryMs),
  );
  if (late > 0)
    await orderDeps.alert(
      'topups:backlog',
      'warning',
      `${late} top-ups are overdue for a status check${capped ? ' (the Relay cap for top-ups is spent)' : ''}.`,
      { late, capped },
    );
  return n;
}

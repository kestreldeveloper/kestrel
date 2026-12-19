import { getRedis } from '../../lib/redis';
import type { Topup } from '../checkout/topup';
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

/** Polls every live top-up (SCAN over checkout:topup:top_*). Returns how many were read. */
export async function pollTopups(max = 200): Promise<number> {
  const redis = getRedis();
  let cursor = '0';
  let n = 0;
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'checkout:topup:top_*', 'COUNT', 100);
    cursor = next;
    for (const key of keys) {
      if (n >= max) return n;
      const raw = await redis.get(key);
      if (!raw) continue;
      await pollTopup(JSON.parse(raw) as Topup);
      n++;
    }
  } while (cursor !== '0');
  return n;
}

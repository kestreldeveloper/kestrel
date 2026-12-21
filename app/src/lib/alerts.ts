/**
 * Push alerts for things a person must act on, sent to `ALERT_WEBHOOK_URL` (Slack, Discord and Telegram
 * accept the same `text`/`content` body; for Telegram the URL is `.../bot<token>/sendMessage?chat_id=<id>`). Everything is also logged, and a failed send never affects the caller. One alert per key
 * per hour, so a retrying job cannot flood the channel.
 *
 * Delivery never depends on Redis: the once-an-hour marker is a Redis SET NX on a connection with no offline queue,
 * raced against a short timeout. When Redis does not answer in time (down, restarting, full), the alert is SENT, and
 * a bounded in-process marker keeps this process to one message per key per hour until Redis is back. The webhook
 * post has its own timeout, so `sendAlert` always returns within about markerTimeoutMs + postTimeoutMs.
 */
import { config } from '../config';
import { logger } from './logger';
import { getFastRedis } from './redis';

type MarkerStore = { set(...args: [string, string, 'EX', number, 'NX']): Promise<string | null> };

export const alertSettings = {
  url: config.ALERT_WEBHOOK_URL,
  repeatSec: 3600,
  /** How long the Redis marker may take before the alert is sent without it. */
  markerTimeoutMs: 500,
  postTimeoutMs: 5000,
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  redis: (): MarkerStore => getFastRedis() as unknown as MarkerStore,
};

/** Discord refuses a message over 2000 characters, Telegram over 4096; the log line keeps the full details. */
const TEXT_MAX = 1900;

export type AlertLevel = 'warning' | 'critical';

/** Keys this process posted within the window (bounded: the oldest entries are dropped first). */
const LOCAL_MAX = 1000;
const local = new Map<string, number>();
function remember(key: string, now: number) {
  local.delete(key);
  local.set(key, now);
  while (local.size > LOCAL_MAX) local.delete(local.keys().next().value as string);
}

function timeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      t = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

/**
 * True when this key may post now. This process's own marker is checked first (it already posted within the hour);
 * then Redis decides for every process. When Redis does not answer in time, the alert goes out.
 */
async function claim(key: string, now: number): Promise<boolean> {
  const last = local.get(key);
  if (last !== undefined && now - last < alertSettings.repeatSec * 1000) return false;
  let marker: Promise<string | null>;
  try {
    const redis = alertSettings.redis();
    marker = ready(redis).then(() => redis.set(`alert:${key}`, '1', 'EX', alertSettings.repeatSec, 'NX'));
  } catch (err) {
    marker = Promise.reject(err);
  }
  try {
    const first = await timeout(marker, alertSettings.markerTimeoutMs, 'alert marker');
    if (first !== 'OK') return false;
  } catch (err) {
    marker.catch(() => {}); // a late answer or failure is ignored
    logger.warn(
      { err: String(err), alert: key },
      'alert marker unavailable; sending anyway, deduped in this process',
    );
  }
  remember(key, now);
  return true;
}

/** A connection still connecting (just created, or reconnecting) is given until the marker timeout to be ready. */
function ready(redis: MarkerStore): Promise<void> {
  const r = redis as MarkerStore & { status?: string; once?: (e: string, f: () => void) => void };
  if (!r.status || r.status === 'ready' || !r.once) return Promise.resolve();
  if (r.status === 'end') return Promise.reject(new Error('alert connection closed'));
  return new Promise((resolve) => r.once?.('ready', () => resolve()));
}

/** `key` decides what counts as the same alert. Details must not hold secrets or buyer content. */
export async function sendAlert(
  key: string,
  level: AlertLevel,
  message: string,
  details: Record<string, unknown> = {},
): Promise<boolean> {
  const line = { alert: key, ...details };
  if (level === 'critical') logger.error(line, message);
  else logger.warn(line, message);
  if (!alertSettings.url) return false;
  try {
    if (!(await claim(key, Date.now()))) return false;
    const text = `[kestrel ${level}] ${message}\n${JSON.stringify(details)}`.slice(0, TEXT_MAX);
    const res = await timeout(
      alertSettings.fetch(alertSettings.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, content: text }),
        signal: AbortSignal.timeout(alertSettings.postTimeoutMs),
      }),
      alertSettings.postTimeoutMs + 100,
      'alert post',
    );
    if (!res.ok) throw new Error(`webhook answered ${res.status}`);
    return true;
  } catch (err) {
    logger.error({ err: String(err), alert: key }, 'could not deliver alert');
    return false;
  }
}

/** Tests only: forget the in-process markers. */
export function resetLocalAlertMarkers(): void {
  local.clear();
}

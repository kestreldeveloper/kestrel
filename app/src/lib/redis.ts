import { Redis } from 'ioredis';
import { config } from '../config';
import { logger } from './logger';

/** BullMQ requires `maxRetriesPerRequest: null`. */
export function createRedis(): Redis {
  const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  redis.on('error', (err) => logger.warn({ err: err.message }, 'redis connection error'));
  return redis;
}

let shared: Redis | undefined;
/** Shared app connection (lazy singleton). */
export function getRedis(): Redis {
  shared ??= createRedis();
  return shared;
}

/**
 * A connection that never waits for Redis: no offline queue and one retry per command, so a command fails at once
 * while Redis is down instead of queueing for ever. For alert markers and health probes only (never for jobs).
 */
export function createFastRedis(url: string = config.REDIS_URL): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 1000,
    lazyConnect: false,
    retryStrategy: (times) => Math.min(times * 500, 5000),
  });
  redis.on('error', () => {}); // the caller sees the failed command; the outage itself is logged by the app client
  return redis;
}

let fast: Redis | undefined;
export function getFastRedis(): Redis {
  fast ??= createFastRedis();
  return fast;
}

export async function closeRedis(): Promise<void> {
  const r = shared;
  const f = fast;
  shared = undefined;
  fast = undefined;
  f?.disconnect();
  if (r) await r.quit();
}

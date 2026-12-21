import { createHash, randomUUID } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import type { Redis } from 'ioredis';
import type { Env } from './http';
import { logger } from './logger';
import { getRedis } from './redis';

// Idempotency-Key for POST routes (spec section 5). Keyed by (key, route, caller):
//   - first request: an in-progress marker is set with SET NX (one runner per key), the handler runs, and a response
//     under 500 is stored (status, content type, body, request body hash) for 24 hours;
//   - same key, same body: the stored response is replayed (header `idempotent-replayed: true`), the handler does not run;
//   - same key, different body: 409; same key while the first is still running: 409 with Retry-After;
//   - a malformed key: 400; no key: the request runs as usual unless `required` is set (then 400);
//   - a 5xx (or a thrown error) is not stored: the marker is removed so the caller can retry with the same key.
// Redis unreachable: 503 (fail closed: never run a keyed request without the guard).

export const IDEMPOTENCY_HEADER = 'idempotency-key';
const KEY = /^[\x21-\x7e]{8,128}$/;

export type IdempotencyOptions = {
  /** Who is calling (API key id, org id, signed-in address). Two callers never share a key. */
  caller?: (c: Context<Env>) => string | Promise<string>;
  /** Refuse POSTs without the header. */
  required?: boolean;
  ttlSec?: number;
  /** How long a request may hold the in-progress marker. */
  lockSec?: number;
  redis?: () => Redis;
};

type Stored =
  | { state: 'running'; bodyHash: string; token: string }
  | { state: 'done'; bodyHash: string; status: number; contentType: string | null; body: string };

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Default caller: a hash of the Authorization header, else the signed-in address, else one shared anonymous bucket. */
export const defaultCaller = (c: Context<Env>): string => {
  const auth = c.req.header('authorization');
  if (auth) return `auth:${sha256(auth)}`;
  const user = c.get('user');
  if (user?.address) return `user:${user.address.toLowerCase()}`;
  return 'anonymous';
};

const problem = (c: Context<Env>, status: 400 | 409 | 503, code: string, message: string) =>
  c.json({ error: { code, message } }, status);

// Removes the in-progress marker only while it is still ours (the value is JSON carrying our token).
const RELEASE =
  "local v = redis.call('get', KEYS[1]) if v and cjson.decode(v).token == ARGV[1] then " +
  "return redis.call('del', KEYS[1]) else return 0 end";
// Replaces the marker with the stored response only while it is still ours.
const STORE =
  "local v = redis.call('get', KEYS[1]) if v and cjson.decode(v).token == ARGV[1] then " +
  "redis.call('set', KEYS[1], ARGV[2], 'EX', ARGV[3]) return 1 else return 0 end";

export function idempotency(opts: IdempotencyOptions = {}): MiddlewareHandler<Env> {
  const ttlSec = opts.ttlSec ?? 24 * 3600;
  const lockSec = opts.lockSec ?? 60;
  const caller = opts.caller ?? defaultCaller;
  const redisOf = opts.redis ?? getRedis;
  return async (c, next) => {
    if (c.req.method !== 'POST') return next();
    const key = c.req.header(IDEMPOTENCY_HEADER);
    if (key === undefined) {
      if (opts.required)
        return problem(c, 400, 'VALIDATION', 'Send an Idempotency-Key header with this request.');
      return next();
    }
    if (!KEY.test(key))
      return problem(
        c,
        400,
        'VALIDATION',
        'The Idempotency-Key must be 8 to 128 visible characters (no spaces), for example a UUID.',
      );
    const route = `${c.req.method} ${c.req.path}`;
    const who = await caller(c);
    const redisKey = `kestrel:idem:${sha256(`${who}\n${route}\n${key}`)}`;
    // Hono keeps the body, so the handler can still read it after this.
    const bodyHash = sha256(await c.req.text());
    const token = randomUUID();
    const redis = redisOf();
    let existing: string | null;
    try {
      const claimed = await redis.set(
        redisKey,
        JSON.stringify({ state: 'running', bodyHash, token } satisfies Stored),
        'EX',
        lockSec,
        'NX',
      );
      existing = claimed === 'OK' ? null : await redis.get(redisKey);
      // the marker expired between SET and GET: one more try
      if (claimed !== 'OK' && existing === null) {
        const again = await redis.set(
          redisKey,
          JSON.stringify({ state: 'running', bodyHash, token } satisfies Stored),
          'EX',
          lockSec,
          'NX',
        );
        if (again !== 'OK') existing = await redis.get(redisKey);
        if (again !== 'OK' && existing === null)
          return problem(
            c,
            409,
            'CONFLICT',
            'A request with this Idempotency-Key is still running. Try again.',
          );
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'idempotency store unreachable');
      return problem(
        c,
        503,
        'NO_CAPACITY',
        'We cannot take this request safely right now. Please try again.',
      );
    }
    if (existing !== null) {
      let prior: Stored;
      try {
        prior = JSON.parse(existing) as Stored;
      } catch {
        return problem(c, 409, 'CONFLICT', 'This Idempotency-Key cannot be used again.');
      }
      if (prior.bodyHash !== bodyHash)
        return problem(c, 409, 'CONFLICT', 'This Idempotency-Key was already used with a different request.');
      if (prior.state === 'running') {
        c.header('retry-after', '2');
        return problem(
          c,
          409,
          'CONFLICT',
          'A request with this Idempotency-Key is still running. Try again.',
        );
      }
      c.header('idempotent-replayed', 'true');
      if (prior.contentType) c.header('content-type', prior.contentType);
      return c.body(prior.body, prior.status as 200);
    }

    try {
      await next();
    } catch (err) {
      await redis.eval(RELEASE, 1, redisKey, token).catch(() => 0);
      throw err;
    }
    const res = c.res;
    if (res.status >= 500) {
      await redis.eval(RELEASE, 1, redisKey, token).catch(() => 0);
      return;
    }
    try {
      const body = await res.clone().text();
      const stored: Stored = {
        state: 'done',
        bodyHash,
        status: res.status,
        contentType: res.headers.get('content-type'),
        body,
      };
      await redis.eval(STORE, 1, redisKey, token, JSON.stringify(stored), String(ttlSec));
    } catch (err) {
      // the handler already ran; the in-progress marker stays until lockSec, so a quick retry gets 409, not a rerun
      logger.error({ err: (err as Error).message, route }, 'idempotent response not stored');
    }
  };
}

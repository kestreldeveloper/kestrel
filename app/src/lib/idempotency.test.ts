import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import type { Redis } from 'ioredis';
import { AppError } from './errors';
import { type Env, jsonError } from './http';
import { idempotency } from './idempotency';
import { closeRedis, getRedis } from './redis';

let calls = 0;
let gate: Promise<void> | null = null;

function app(opts: Parameters<typeof idempotency>[0] = {}) {
  const a = new Hono<Env>();
  a.onError(jsonError);
  a.use('/v1/*', idempotency(opts));
  a.post('/v1/orders', async (c) => {
    const body = (await c.req.json()) as { amount?: number };
    calls++;
    if (gate) await gate;
    if (body.amount === 500) throw new Error('boom');
    if (body.amount === 400) throw new AppError('VALIDATION', 'Bad amount.');
    return c.json({ n: calls, amount: body.amount }, 201);
  });
  a.post('/v1/other', (c) => c.json({ other: true }, 201));
  a.get('/v1/orders', (c) => c.json({ list: true }));
  return a;
}

const post = (
  a: Hono<Env>,
  body: unknown,
  key?: string,
  extra: Record<string, string> = {},
  path = '/v1/orders',
) =>
  a.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}), ...extra },
    body: JSON.stringify(body),
  });

beforeEach(async () => {
  calls = 0;
  gate = null;
  const keys = await getRedis().keys('kestrel:idem:*');
  if (keys.length) await getRedis().del(...keys);
});

afterAll(closeRedis);

describe('Idempotency-Key', () => {
  test('same key, same body: the stored response is replayed and the handler runs once', async () => {
    const a = app();
    const first = await post(a, { amount: 5 }, 'key-00000001');
    expect(first.status).toBe(201);
    const second = await post(a, { amount: 5 }, 'key-00000001');
    expect(second.status).toBe(201);
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect(second.headers.get('content-type')).toContain('application/json');
    expect(await second.json()).toEqual(await first.json());
    expect(calls).toBe(1);
  });

  test('a 4xx answer is stored too (the same request gets the same answer)', async () => {
    const a = app();
    expect((await post(a, { amount: 400 }, 'key-00000400')).status).toBe(400);
    expect((await post(a, { amount: 400 }, 'key-00000400')).status).toBe(400);
    expect(calls).toBe(1);
  });

  test('same key, different body: 409, handler not run', async () => {
    const a = app();
    await post(a, { amount: 5 }, 'key-00000002');
    const r = await post(a, { amount: 6 }, 'key-00000002');
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: { message: string } }).error.message).toContain('different request');
    expect(calls).toBe(1);
  });

  test('malformed key: 400; no key: runs as usual (or 400 when required); GET untouched', async () => {
    const a = app();
    for (const bad of ['short', 'has space inside', 'x'.repeat(129)])
      expect((await post(a, { amount: 5 }, bad)).status).toBe(400);
    expect(calls).toBe(0);
    expect((await post(a, { amount: 5 })).status).toBe(201);
    expect((await post(a, { amount: 5 })).status).toBe(201);
    expect(calls).toBe(2);
    expect((await post(app({ required: true }), { amount: 5 })).status).toBe(400);
    expect((await a.request('/v1/orders', { headers: { 'idempotency-key': 'bad' } })).status).toBe(200);
  });

  test('two at once with one key: one runs, the other gets 409 while it is running', async () => {
    const a = app();
    let open: () => void = () => {};
    gate = new Promise((r) => {
      open = r;
    });
    const p1 = post(a, { amount: 5 }, 'key-00000003');
    await Bun.sleep(30);
    const r2 = await post(a, { amount: 5 }, 'key-00000003');
    expect(r2.status).toBe(409);
    expect(r2.headers.get('retry-after')).toBe('2');
    open();
    expect((await p1).status).toBe(201);
    gate = null;
    const r3 = await post(a, { amount: 5 }, 'key-00000003');
    expect(r3.headers.get('idempotent-replayed')).toBe('true');
    expect(calls).toBe(1);
  });

  test('a 5xx is not stored: the same key may retry', async () => {
    const a = app();
    expect((await post(a, { amount: 500 }, 'key-00000500')).status).toBe(500);
    expect((await post(a, { amount: 500 }, 'key-00000500')).status).toBe(500);
    expect(calls).toBe(2);
  });

  test('scoped by caller and route', async () => {
    const a = app();
    await post(a, { amount: 5 }, 'key-00000004', { authorization: 'Bearer one' });
    const other = await post(a, { amount: 5 }, 'key-00000004', { authorization: 'Bearer two' });
    expect(other.headers.get('idempotent-replayed')).toBeNull();
    expect(calls).toBe(2);
    const route = await post(a, { amount: 5 }, 'key-00000004', { authorization: 'Bearer one' }, '/v1/other');
    expect(route.headers.get('idempotent-replayed')).toBeNull();
    const custom = app({ caller: () => 'api-key-1' });
    await post(custom, { amount: 7 }, 'key-00000005', { authorization: 'Bearer a' });
    const same = await post(custom, { amount: 7 }, 'key-00000005', { authorization: 'Bearer b' });
    expect(same.headers.get('idempotent-replayed')).toBe('true');
  });

  test('stored for 24 hours', async () => {
    await post(app(), { amount: 5 }, 'key-00000006');
    const [k] = await getRedis().keys('kestrel:idem:*');
    const ttl = await getRedis().ttl(k as string);
    expect(ttl).toBeGreaterThan(24 * 3600 - 10);
    expect(ttl).toBeLessThanOrEqual(24 * 3600);
  });

  test('Redis down: 503 and the handler does not run (fail closed)', async () => {
    const broken = {
      set: async () => {
        throw new Error('down');
      },
      get: async () => {
        throw new Error('down');
      },
    } as unknown as Redis;
    const r = await post(app({ redis: () => broken }), { amount: 5 }, 'key-00000007');
    expect(r.status).toBe(503);
    expect(calls).toBe(0);
  });
});

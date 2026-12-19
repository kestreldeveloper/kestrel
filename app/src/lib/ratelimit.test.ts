import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { type Context, Hono } from 'hono';
import { type Env, jsonError } from './http';
import { clientIp, ipBucket, proxySettings, rateLimit, rateLimitSettings } from './ratelimit';
import { closeRedis, getRedis } from './redis';

afterAll(closeRedis);

test('rate limit returns 429 after N', async () => {
  const app = new Hono<Env>();
  app.onError(jsonError);
  const id = `t${Date.now()}${Math.random()}`;
  app.get('/x', rateLimit({ name: 'test', key: () => id, points: 3, windowSec: 30 }), (c) =>
    c.json({ ok: true }),
  );
  for (let i = 0; i < 3; i++) expect((await app.request('/x')).status).toBe(200);
  const res = await app.request('/x');
  expect(res.status).toBe(429);
  expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe('RATE_LIMITED');
});

test('empty key skips limiting', async () => {
  const app = new Hono<Env>();
  app.get('/x', rateLimit({ name: 'skip', key: () => '', points: 1, windowSec: 30 }), (c) => c.json({}));
  for (let i = 0; i < 3; i++) expect((await app.request('/x')).status).toBe(200);
});

test('BACKLOG 89: an unreachable Redis fails closed with 503 instead of hanging the request', async () => {
  const r = getRedis();
  const never = () => new Promise<never>(() => {});
  const multi = spyOn(r, 'multi').mockImplementation((() => {
    const m = { incr: () => m, expire: () => m, ttl: () => m, exec: never };
    return m;
  }) as unknown as typeof r.multi);
  const saved = rateLimitSettings.timeoutMs;
  rateLimitSettings.timeoutMs = 100;
  try {
    const app = new Hono<Env>();
    app.onError(jsonError);
    let reached = false;
    app.get('/x', rateLimit({ name: 'down', key: () => 'k', points: 5, windowSec: 30 }), (c) => {
      reached = true;
      return c.json({});
    });
    const res = await Promise.race([
      app.request('/x'),
      new Promise<'no reply'>((done) => setTimeout(() => done('no reply'), 3000)),
    ]);
    expect(res).not.toBe('no reply');
    if (res === 'no reply') return;
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(reached).toBe(false);
  } finally {
    rateLimitSettings.timeoutMs = saved;
    multi.mockRestore();
  }
});

describe('L-2: clientIp', () => {
  const ctx = (headers: Record<string, string>, peer?: string) =>
    ({
      req: { header: (n: string) => headers[n] },
      env: peer ? { requestIP: () => ({ address: peer, family: 'IPv4', port: 1 }) } : undefined,
    }) as unknown as Context;
  const spoof = { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '5.6.7.8' };

  test('F11/F24: only X-Forwarded-For from a loopback proxy (Caddy) is believed, its last hop', () => {
    expect(clientIp(ctx({ 'x-forwarded-for': '5.6.7.8' }, '127.0.0.1'))).toBe('5.6.7.8');
    expect(clientIp(ctx({ 'x-forwarded-for': '5.6.7.8' }, '::ffff:127.0.0.1'))).toBe('5.6.7.8');
    // a client-sent X-Forwarded-For that a proxy appended to: the hop the proxy saw, never the client's own claim
    expect(clientIp(ctx({ 'x-forwarded-for': '5.6.7.8, 9.9.9.9' }, '::1'))).toBe('9.9.9.9');
  });
  test('F11/F24: a spoofed CF-Connecting-IP or True-Client-IP from a loopback peer changes nothing', () => {
    const real = clientIp(ctx({ 'x-forwarded-for': '5.6.7.8' }, '127.0.0.1'));
    for (const h of ['cf-connecting-ip', 'true-client-ip']) {
      expect(clientIp(ctx({ [h]: '1.2.3.4', 'x-forwarded-for': '5.6.7.8' }, '127.0.0.1'))).toBe(real);
      // without X-Forwarded-For the loopback peer itself, never the header
      expect(clientIp(ctx({ [h]: '1.2.3.4' }, '127.0.0.1'))).toBe('127.0.0.1');
    }
  });
  test('a client reaching the origin directly cannot pick its own bucket', () => {
    expect(clientIp(ctx(spoof, '203.0.113.9'))).toBe('203.0.113.9');
    expect(clientIp(ctx(spoof, '172.32.0.1'))).toBe('172.32.0.1');
    // F11: a private but not loopback peer (another host on the network, the Docker bridge) is not our proxy
    expect(clientIp(ctx(spoof, '172.18.0.1'))).toBe('172.18.0.1');
    expect(clientIp(ctx(spoof, '10.0.0.5'))).toBe('10.0.0.5');
  });
  test('TRUST_PROXY=false ignores the headers from any peer', () => {
    proxySettings.trust = false;
    try {
      expect(clientIp(ctx(spoof, '127.0.0.1'))).toBe('127.0.0.1');
    } finally {
      proxySettings.trust = true;
    }
  });
});

test('ipBucket keeps IPv4 whole and reduces IPv6 to its /64', () => {
  expect(ipBucket('1.2.3.4')).toBe('1.2.3.4');
  expect(ipBucket('::ffff:1.2.3.4')).toBe('1.2.3.4');
  expect(ipBucket('2001:db8:1:2:3:4:5:6')).toBe(ipBucket('2001:0db8:0001:0002::9'));
  expect(ipBucket('2001:db8:1:2::1')).not.toBe(ipBucket('2001:db8:1:3::1'));
  expect(ipBucket('::1')).toBe('0000:0000:0000:0000::/64');
});

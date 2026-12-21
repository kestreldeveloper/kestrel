// Outside-audit regressions on 9cc5830 (limits): LIM-02 (project audit) / L-2 (second audit). Each test is an audit
// PoC turned around to assert the SAFE outcome, so it FAILS on 9cc5830 and passes on the fix.
//
// The per-network day limits (org creation) keyed their bucket on hashIp(ip), salted with the UTC date: at 00:00 UTC a
// network got a fresh bucket, so twice the daily limit passed within minutes. Now the key is stable and day-long
// limits are sliding 24 h windows.
import { afterAll, beforeEach, expect, setSystemTime, test } from 'bun:test';
import type { Context } from 'hono';
import { config } from '../config';
import { enforceNetworkLimit, orgCreateLimit } from './ratelimit';
import { closeRedis, getRedis } from './redis';

beforeEach(async () => {
  const keys = [...(await getRedis().keys('rl:*org-create*')), ...(await getRedis().keys('rl:*audit-day*'))];
  if (keys.length) await getRedis().del(...keys);
});
afterAll(async () => {
  setSystemTime();
  await closeRedis();
});

const ctx = (ip: string) =>
  ({
    req: { header: (n: string) => (n.toLowerCase() === 'x-forwarded-for' ? ip : undefined) },
    header: () => undefined,
  }) as unknown as Context;

async function tryCreate(ip: string): Promise<boolean> {
  try {
    await orgCreateLimit(ctx(ip) as never);
    return true;
  } catch {
    return false;
  }
}

test('project audit PoC turned around: the org-creation limit is not doubled across UTC midnight', async () => {
  const ip = '198.51.100.44';
  const limit = config.ORG_CREATE_PER_IP_DAY;
  let allowed = 0;
  setSystemTime(new Date('2026-12-21T23:59:00Z'));
  for (let i = 0; i < limit + 2; i++) if (await tryCreate(ip)) allowed++;
  expect(allowed).toBe(limit);
  setSystemTime(new Date('2026-12-22T00:01:00Z'));
  for (let i = 0; i < limit + 2; i++) if (await tryCreate(ip)) allowed++;
  expect(allowed).toBe(limit);
  // the window slides: 24 h after the first creations the network has its limit again, and no more
  setSystemTime(new Date('2026-12-22T23:59:30Z'));
  let later = 0;
  for (let i = 0; i < limit + 2; i++) if (await tryCreate(ip)) later++;
  expect(later).toBe(limit);
});

test('second audit PoC turned around: 23:59:50Z then 00:00:10Z gives the daily limit once, not twice', async () => {
  const IP = '198.51.100.23';
  const PER_DAY = 5;
  const c = { header: () => {} };
  const create = () =>
    enforceNetworkLimit(c, 'audit-day', IP, PER_DAY, 20, 86_400).then(
      () => 'ok',
      (e) => (e as { code?: string }).code ?? String(e),
    );
  setSystemTime(new Date('2026-12-21T23:59:50Z'));
  const before = [];
  for (let i = 0; i < PER_DAY + 1; i++) before.push(await create());
  setSystemTime(new Date('2026-12-22T00:00:10Z'));
  const after = [];
  for (let i = 0; i < PER_DAY + 1; i++) after.push(await create());
  expect([...before, ...after].filter((x) => x === 'ok').length).toBe(PER_DAY);
  expect(after.every((x) => x === 'RATE_LIMITED')).toBe(true);
});

test('a refused request names when the oldest counted one leaves (Retry-After)', async () => {
  let retry = '';
  const c = {
    header: (k: string, v?: string) => {
      if (k === 'retry-after') retry = v ?? '';
    },
  };
  setSystemTime(new Date('2026-12-21T10:00:00Z'));
  for (let i = 0; i < 2; i++) await enforceNetworkLimit(c, 'audit-day', '198.51.100.99', 2, 20, 86_400);
  setSystemTime(new Date('2026-12-21T16:00:00Z'));
  await expect(enforceNetworkLimit(c, 'audit-day', '198.51.100.99', 2, 20, 86_400)).rejects.toThrow();
  expect(Number(retry)).toBe(18 * 3600);
});

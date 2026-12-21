// r1b-ops-01 (alert part) and the worker heartbeat. An advance or settlement job that used all its attempts alerts a
// person once per order (then at most hourly); retries before the last attempt and other jobs stay quiet.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alertSettings, resetLocalAlertMarkers } from './alerts';
import { alertOnExhaustedJobs, startHeartbeat } from './liveness';
import { closeRedis, getRedis } from './redis';

const saved = { ...alertSettings };
let posts: string[] = [];
beforeEach(async () => {
  posts = [];
  resetLocalAlertMarkers();
  alertSettings.url = 'https://hooks.test/x';
  alertSettings.fetch = async (_u, init) => {
    posts.push(JSON.parse(String(init.body)).text);
    return new Response('ok');
  };
  const keys = await getRedis().keys('alert:orders:job-failed:*');
  if (keys.length) await getRedis().del(...keys);
});
afterEach(() => Object.assign(alertSettings, saved));
afterAll(closeRedis);

type Handler = (job: unknown, err: Error) => void;
function fakeWorker() {
  let h: Handler = () => {};
  return {
    on: (_e: string, fn: Handler) => {
      h = fn;
    },
    fail: (name: string, attemptsMade: number, data: unknown = {}) =>
      h({ name, attemptsMade, opts: { attempts: 3 }, data }, new Error('connect ECONNREFUSED')),
  };
}

test('an exhausted advance alerts once per order; earlier attempts and other jobs do not', async () => {
  const w = fakeWorker();
  alertOnExhaustedJobs(w as never);
  w.fail('advance', 1, { orderId: 'ord_a' });
  w.fail('advance', 2, { orderId: 'ord_a' });
  w.fail('webhooks-drain', 3);
  w.fail('topups', 3);
  await Bun.sleep(50);
  expect(posts).toHaveLength(0);
  w.fail('advance', 3, { orderId: 'ord_a' });
  await Bun.sleep(50);
  w.fail('advance', 3, { orderId: 'ord_a' }); // the sweep re-queued it and it failed again within the hour
  w.fail('advance', 3, { orderId: 'ord_b' });
  w.fail('settlement-reconcile', 3);
  await Bun.sleep(100);
  expect(posts).toHaveLength(3);
  expect(posts.filter((p) => p.includes('ord_a'))).toHaveLength(1);
  expect(posts[0]).toContain('[kestrel critical] Order job failed 3 times: advance for ord_a');
});

test('the heartbeat file is written now and refreshed; an empty path is off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kestrel-hb-'));
  const file = join(dir, 'sub', 'heartbeat');
  const stop = startHeartbeat(file, 50);
  try {
    const first = statSync(file).mtimeMs;
    expect(JSON.parse(readFileSync(file, 'utf8')).pid).toBe(process.pid);
    await Bun.sleep(120);
    expect(statSync(file).mtimeMs).toBeGreaterThan(first);
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
  expect(startHeartbeat('')).toBeInstanceOf(Function);
});

test('a stuck top-up polled every 10 s for an hour posts exactly one alert', async () => {
  const { orderDeps, orderSettings } = await import('../modules/orders/advance');
  const { pollTopup } = await import('../modules/orders/topups');
  const saved = { now: orderDeps.now, relayStatus: orderDeps.relayStatus, alert: orderDeps.alert };
  const topupId = `top_drill_${Date.now()}`;
  const t0 = Date.now();
  let now = t0;
  orderDeps.now = () => now;
  orderDeps.relayStatus = async () => 'pending';
  orderDeps.alert = (await import('./alerts')).sendAlert;
  try {
    const topup = { topupId, relayRequestId: '0xdrill', createdAt: t0 } as never;
    const polls = Math.floor((orderSettings.stuckSec * 1000 + 3_600_000 - 1) / 10_000);
    for (let i = 0; i <= polls; i++) {
      now = t0 + i * 10_000;
      await pollTopup(topup);
    }
    expect(posts.filter((p) => p.includes('Top-up route stuck'))).toHaveLength(1);
  } finally {
    Object.assign(orderDeps, saved);
    await getRedis().del(`kestrel:topup-status:${topupId}`, `alert:topup-stuck:${topupId}`);
  }
}, 30_000);

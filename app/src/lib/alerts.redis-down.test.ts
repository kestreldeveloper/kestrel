// r1b-ops-07 regression (the review PoC alert-without-redis). With Redis down an alert is still posted, once per key
// per hour, and sendAlert returns at once instead of hanging the caller. Each case runs in a child process whose
// REDIS_URL points at a port where nothing listens, exactly as a stopped Redis looks to the app.
import { expect, test } from 'bun:test';
import { join } from 'node:path';

const APP = join(import.meta.dir, '../..');
const DEAD = 'redis://127.0.0.1:1/0';

async function child(code: string, timeoutMs = 8000): Promise<string> {
  const p = Bun.spawn([process.execPath, '-e', code], {
    cwd: APP,
    env: { ...process.env, REDIS_URL: DEAD, LOG_LEVEL: 'silent' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const killer = setTimeout(() => p.kill(), timeoutMs);
  const out = await new Response(p.stdout).text();
  await p.exited;
  clearTimeout(killer);
  return out.trim() || `no answer within ${timeoutMs} ms (killed)`;
}

const PRELUDE = `
const { alertSettings, sendAlert } = await import('./src/lib/alerts.ts');
const posted = [];
alertSettings.url = 'https://alerts.invalid/hook';
alertSettings.fetch = async (_u, init) => { posted.push(String(init.body)); return new Response('ok'); };
`;

test('a critical alert is still posted while Redis is down, once per key, without hanging', async () => {
  const out = await child(`${PRELUDE}
const t0 = Date.now();
const a = await sendAlert('regress:redis-down', 'critical', 'orders are not moving');
const b = await sendAlert('regress:redis-down', 'critical', 'orders are not moving');
const c = await sendAlert('regress:other', 'critical', 'another cause');
console.log(JSON.stringify({ a, b, c, posts: posted.length, ms: Date.now() - t0 }));
process.exit(0);`);
  console.log(`[r1b-ops-07] sendAlert with Redis down: ${out}`);
  const r = JSON.parse(out.startsWith('{') ? out : '{}');
  expect(r.a).toBe(true); // fdae6f8: never returns, 0 posts
  expect(r.b).toBe(false); // same key again within the hour: deduped in the process
  expect(r.c).toBe(true);
  expect(r.posts).toBe(2);
  expect(r.ms).toBeLessThan(3000);
}, 15_000);

test('a webhook that never answers cannot hold the caller past the post timeout', async () => {
  const out = await child(`${PRELUDE}
alertSettings.postTimeoutMs = 300;
alertSettings.fetch = () => new Promise(() => {});
const t0 = Date.now();
const a = await sendAlert('regress:tarpit', 'critical', 'x');
console.log(JSON.stringify({ a, ms: Date.now() - t0 }));
process.exit(0);`);
  const r = JSON.parse(out.startsWith('{') ? out : '{}');
  expect(r.a).toBe(false);
  expect(r.ms).toBeLessThan(2000);
}, 15_000);

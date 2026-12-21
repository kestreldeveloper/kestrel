// Security review r1b, area B (background-job isolation): the review's proofs of concept, ported. Each test asserts
// the SAFE behaviour. On 8921918 every one fails except r1b-ops-01 (fixed in 8921918 itself). The last test checks
// that the exhausted-job alert still fires on the money queue; it needs the money queue's injection point, so on
// 8921918 it fails for that reason only.
//   r1b-access-01  the endpoint cap races; one drain holds its slot for many attempts; webhooks share the money slots
//   skeptic        a 2xx just under the timeout is never disabled
//   r1b-ops-10     webhook drains share the worker slots with money jobs
//   r1b-ops-06     top-ups past 200 are never polled; 200 junk top-ups cost 200 Relay calls per tick
//   r1b-money-05   the poller has no Relay cap and no backoff
//   skeptic        the Provider (and Relay) budget is shared by public quotes and card issuance
//   r1b-ops-01     a failed advance absorbs every later re-queue
// The suite only uses exports that exist on both 8921918 and the fix; the rest are looked up at run time.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { Queue, Worker } from 'bullmq';
import { and, eq, sql } from 'drizzle-orm';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { webhookDeliveries, webhookEndpoints } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { alertOnExhaustedJobs } from '../../lib/liveness';
import { closeRedis, createRedis, getRedis } from '../../lib/redis';
import type { Topup } from '../checkout/topup';
import { httpSettings, providerRequest } from '../provider/http';
import { ProviderError } from '../provider/types';
import { quoteRelay, relayDeps, relayRequestStatus } from '../relay/client';
import { encryptSecret, webhookKeySettings } from '../webhooks/crypto';
import { webhookDeps } from '../webhooks/events';
import * as jobs from '../webhooks/jobs';
import { createEndpoint, MAX_ENDPOINTS_PER_ORG } from '../webhooks/repository';
import { ssrfDeps } from '../webhooks/ssrf';
import { orderDeps, orderSettings } from './advance';
import * as topups from './topups';
import * as W from './worker';

// biome-ignore lint/suspicious/noExplicitAny: settings that only exist after the fix are looked up at run time
type Loose = Record<string, any>;
const jobsX = jobs as unknown as Loose;
const topupsX = topups as unknown as Loose;
const workerX = W as unknown as Loose;
const relayX = relayDeps as unknown as Loose;

/** runInLane from lib/upstream.ts when it exists (after the fix); before it, there are no lanes. */
async function inLane<T>(lane: string, fn: () => Promise<T>): Promise<T> {
  try {
    const m = (await import(`../../lib/${'upstream'}`)) as Loose;
    return m.runInLane(lane, fn);
  } catch {
    return fn();
  }
}
/** The money queue (kestrel:money) after the fix, the shared orders queue (kestrel:orders) before it. */
const moneyQueue = (): Queue => (workerX.moneyQueue ?? workerX.ordersQueue)();

const real = {
  deps: { ...orderDeps },
  enqueue: webhookDeps.enqueue,
  transport: jobs.deliveryDeps.transport,
  now: jobs.deliveryDeps.now,
  lookup: ssrfDeps.lookup,
  key: webhookKeySettings.key,
  relayFetch: relayDeps.fetch,
  relayTransport: relayX.transport,
  http: { ...httpSettings },
  alertUrl: alertSettings.url,
  alertFetch: alertSettings.fetch,
};

const ORG = (n: number) => `org_${n.toString(16).padStart(32, '0')}`;
const HOOK = (n: number) => `whk_${n.toString(16).padStart(32, '0')}`;

async function clearRedis() {
  const r = getRedis();
  const pats = [
    'webhooks:*',
    'relay:*',
    'provider:*',
    'kestrel:topup*',
    'checkout:topup:*',
    'alert:*',
    'kestrel:lock:*',
  ];
  for (const p of pats) {
    const keys = await r.keys(p);
    if (keys.length) await r.del(...keys);
  }
}

beforeAll(async () => {
  await runMigrations(config.DATABASE_URL);
});
beforeEach(async () => {
  await getDb().execute(sql`TRUNCATE webhook_deliveries, webhook_endpoints, orgs RESTART IDENTITY CASCADE`);
  await clearRedis();
  webhookKeySettings.key = () => 'ab'.repeat(32);
  ssrfDeps.lookup = async () => [{ address: '93.184.215.14', family: 4 }];
  webhookDeps.enqueue = async () => {};
});
afterEach(() => {
  Object.assign(orderDeps, real.deps);
  webhookDeps.enqueue = real.enqueue;
  jobs.deliveryDeps.transport = real.transport;
  jobs.deliveryDeps.now = real.now;
  ssrfDeps.lookup = real.lookup;
  webhookKeySettings.key = real.key;
  relayDeps.fetch = real.relayFetch;
  if (real.relayTransport) relayX.transport = real.relayTransport;
  Object.assign(httpSettings, real.http);
  alertSettings.url = real.alertUrl;
  alertSettings.fetch = real.alertFetch;
});
afterAll(async () => {
  await clearRedis();
  await W.closeOrdersQueue();
  await closeRedis();
  await closeDb();
});

async function org(n: number) {
  await getDb().execute(sql`INSERT INTO orgs (id, name) VALUES (${ORG(n)}, ${`org ${n}`})`);
  return ORG(n);
}
async function endpointWithBacklog(n: number, orgId: string, backlog: number) {
  const id = HOOK(n);
  await getDb()
    .insert(webhookEndpoints)
    .values({
      id,
      orgId,
      url: `https://hooks.example.com/${n}`,
      secretHash: `h${n}`,
      secretEnc: encryptSecret('whsec_x', id),
      events: ['order.paid'],
    });
  const now = Date.now();
  if (backlog)
    await getDb()
      .insert(webhookDeliveries)
      .values(
        Array.from({ length: backlog }, (_, i) => ({
          endpointId: id,
          orgId,
          eventId: `evt_${n.toString(16).padStart(8, '0')}${i.toString(16).padStart(24, '0')}`,
          eventType: 'order.paid',
          body: '{}',
          eventAt: new Date(now - 60_000 + i),
          nextAttemptAt: new Date(now - 1000),
        })),
      );
  return id;
}

// ---------- r1b-access-01: endpoint cap ----------

test('r1b-access-01: the per-org endpoint cap holds when 40 creates arrive together', async () => {
  const orgId = await org(1);
  const N = 40;
  const results = await Promise.allSettled(
    Array.from({ length: N }, (_, i) =>
      createEndpoint({ orgId, url: `https://hooks.example.com/t${i}`, events: ['order.paid'] }),
    ),
  );
  const [row] = await getDb()
    .select({ n: sql<number>`count(*)::int` })
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.orgId, orgId), eq(webhookEndpoints.active, true)));
  console.log(
    `[r1b-access-01] concurrent creates: ${results.filter((r) => r.status === 'fulfilled').length}/${N} kept, active endpoints = ${row?.n} (cap ${MAX_ENDPOINTS_PER_ORG})`,
  );
  expect(row?.n ?? 0).toBeLessThanOrEqual(MAX_ENDPOINTS_PER_ORG);
});

// ---------- r1b-access-01: one drain run is bounded ----------

test('r1b-access-01: a drain of a failing endpoint with a 25-event backlog makes one attempt, then yields', async () => {
  const id = await endpointWithBacklog(1, await org(1), 25);
  let attempts = 0;
  jobs.deliveryDeps.transport = async () => {
    attempts++;
    await Bun.sleep(40); // a tarpit: every attempt runs into the transport timeout
    throw new Error('timeout');
  };
  const t0 = performance.now();
  await jobs.drainEndpoint(id);
  const held = performance.now() - t0;
  console.log(
    `[r1b-access-01] one drain run made ${attempts} attempts, held its slot ${Math.round(held)} ms (at a 10 s timeout: ${attempts * 10} s)`,
  );
  expect(attempts).toBeLessThanOrEqual(1);
});

test('r1b-access-01: a drain of a healthy endpoint stops at the per-run delivery cap and queues the next run', async () => {
  const id = await endpointWithBacklog(2, await org(2), 25);
  const queued: unknown[] = [];
  webhookDeps.enqueue = async (_n, data, opts) => {
    queued.push({ data, opts });
  };
  jobs.deliveryDeps.transport = async () => ({ status: 204 });
  const made = await jobs.drainEndpoint(id);
  const cap = jobsX.drainSettings?.maxDeliveries?.() ?? 10;
  console.log(
    `[r1b-access-01] healthy backlog of 25: one run sent ${made}, next run queued: ${queued.length > 0}`,
  );
  expect(made).toBeLessThanOrEqual(cap);
  expect(queued.length).toBeGreaterThan(0);
});

// ---------- skeptic: slow 2xx just under the timeout ----------

test('skeptic r1b-access-01: an endpoint that answers 2xx just under the timeout is disabled after a run of slow answers', async () => {
  const id = await endpointWithBacklog(3, await org(3), 0);
  let clock = Date.now();
  jobs.deliveryDeps.now = () => clock;
  jobs.deliveryDeps.transport = async () => {
    clock += 9_900; // answers 200 at 9.9 s, every time
    return { status: 200 };
  };
  for (let i = 0; i < jobs.DISABLE_AFTER + 2; i++) {
    await getDb()
      .insert(webhookDeliveries)
      .values({
        endpointId: id,
        orgId: ORG(3),
        eventId: `evt_${i.toString(16).padStart(32, '0')}`,
        eventType: 'order.paid',
        body: '{}',
        eventAt: new Date(clock),
        nextAttemptAt: new Date(clock - 1),
      });
    await jobs.drainEndpoint(id);
  }
  const [ep] = await getDb().select().from(webhookEndpoints).where(eq(webhookEndpoints.id, id));
  console.log(
    `[skeptic] ${jobs.DISABLE_AFTER + 2} answers at 9.9 s: active=${ep?.active} consecutiveFailures=${ep?.consecutiveFailures}`,
  );
  expect(ep?.active).toBe(false);
});

// ---------- r1b-ops-10 / r1b-access-01: webhook drains cannot hold the money slots ----------

test('r1b-ops-10: with every webhook slot held by tarpits, an advance job still starts at once', async () => {
  webhookDeps.enqueue = real.enqueue;
  for (const q of ['orders', 'money', 'webhooks', 'topups'])
    await new Queue(q, { connection: getRedis(), prefix: 'kestrel' }).obliterate({ force: true });
  const ids: string[] = [];
  for (let n = 1; n <= 8; n++) ids.push(await endpointWithBacklog(10 + n, await org(10 + n), 10));
  let inFlight = 0;
  jobs.deliveryDeps.transport = async () => {
    inFlight++;
    await Bun.sleep(1500); // 2xx just under the timeout (compressed)
    inFlight--;
    return { status: 200 };
  };
  const w = await W.startOrderWorker();
  try {
    let advanceStarted = 0;
    w.worker.on('active', (job) => {
      if (job.name === 'advance') advanceStarted = performance.now();
    });
    for (const id of ids) await jobs.scheduleDrain(id);
    const until = Date.now() + 3000;
    while (inFlight < 4 && Date.now() < until) await Bun.sleep(20);
    const t0 = performance.now();
    await W.enqueueAdvance('ord_iso_probe');
    const deadline = Date.now() + 8000;
    while (!advanceStarted && Date.now() < deadline) await Bun.sleep(10);
    const waited = advanceStarted ? Math.round(advanceStarted - t0) : null;
    console.log(
      `[r1b-ops-10] ${inFlight} tarpit deliveries in flight; advance started after ${waited ?? '> 8000'} ms (sweep interval ${orderSettings.sweepEveryMs} ms)`,
    );
    expect(waited).not.toBeNull();
    expect(waited as number).toBeLessThan(1000);
  } finally {
    await w.close();
    for (const q of ['orders', 'money', 'webhooks', 'topups'])
      await new Queue(q, { connection: getRedis(), prefix: 'kestrel' }).obliterate({ force: true });
  }
}, 30_000);

// ---------- r1b-ops-06 / r1b-money-05: the top-up poller ----------

function stuckTopup(i: number, now: number): Topup {
  return { topupId: `top_${i}`, relayRequestId: `0x${i}`, createdAt: now - 60_000 } as unknown as Topup;
}

test('r1b-ops-06: every live top-up is polled, so a stuck route always alerts (300 top-ups, 3 ticks)', async () => {
  const now = Date.now();
  const total = 300;
  for (let i = 0; i < total; i++) {
    const t = stuckTopup(i, now);
    await getRedis().set(`checkout:topup:${t.topupId}`, JSON.stringify(t), 'EX', 3 * 24 * 3600);
    await getRedis().set(
      `kestrel:topup-status:${t.topupId}`,
      JSON.stringify({
        state: 'pending',
        checkedAt: now,
        firstPendingAt: now - (orderSettings.stuckSec + 60) * 1000,
      }),
    );
  }
  const alerted = new Set<string>();
  orderDeps.relayStatus = async () => 'pending';
  orderDeps.alert = async (key: string) => {
    if (key.startsWith('topup-stuck:')) alerted.add(key);
    return true;
  };
  const s = topupsX.topupSettings;
  const saved = s && { ...s };
  if (s) s.relayCallsPerMin = () => 1000; // this test is about coverage; the cap has its own test below
  const rb = (await import('../relay/client')) as Loose;
  const savedRelay = rb.relayBudget && { ...rb.relayBudget };
  if (rb.relayBudget) rb.relayBudget.perMin = () => 2000;
  try {
    for (let tick = 0; tick < 3; tick++) await topups.pollTopups();
  } finally {
    if (s) Object.assign(s, saved);
    if (rb.relayBudget && savedRelay) Object.assign(rb.relayBudget, savedRelay);
  }
  console.log(`[r1b-ops-06] ${total} stuck top-ups: ${alerted.size} alerted after 3 ticks`);
  expect(alerted.size).toBe(total);
});

test('r1b-ops-06 skep-06 / r1b-money-05: junk top-ups cost at most the per-minute cap; finished ones cost nothing; checks back off', async () => {
  const now = Date.now();
  for (let i = 0; i < 250; i++)
    await getRedis().set(
      `checkout:topup:top_${i}`,
      JSON.stringify({ topupId: `top_${i}`, relayRequestId: `r${i}`, createdAt: now }),
      'EX',
      3 * 86400,
    );
  for (let i = 250; i < 350; i++) {
    await getRedis().set(
      `checkout:topup:top_${i}`,
      JSON.stringify({ topupId: `top_${i}`, relayRequestId: `r${i}`, createdAt: now - 3600_000 }),
      'EX',
      3 * 86400,
    );
    await getRedis().set(
      `kestrel:topup-status:top_${i}`,
      JSON.stringify({ state: 'success', checkedAt: now, firstPendingAt: now - 600_000 }),
    );
  }
  let calls = 0;
  orderDeps.relayStatus = async () => {
    calls++;
    return 'waiting';
  };
  orderDeps.now = () => now + 60_000;
  orderDeps.alert = async () => true;
  const cap = topupsX.topupSettings?.relayCallsPerMin?.() ?? config.TOPUP_RELAY_CALLS_PER_MIN;
  await topups.pollTopups();
  const first = calls;
  await topups.pollTopups(); // the next tick, same minute: nothing is due again yet and the cap is spent
  console.log(
    `[r1b-ops-06 skep-06] tick 1: ${first} Relay status calls (cap ${cap}/min), tick 2: ${calls - first}; 100 finished top-ups among 350`,
  );
  expect(first).toBeLessThanOrEqual(cap ?? 30);
  expect(calls - first).toBe(0);
});

// ---------- skeptic: Provider and Relay budgets split by lane ----------

test('skeptic: a public quote flood that spends the Provider budget never refuses a fulfilment call', async () => {
  let sent = 0;
  httpSettings.fetch = async () => {
    sent++;
    await Bun.sleep(2);
    return new Response(JSON.stringify({ success: true, data: { ok: 1 } }), { status: 200 });
  };
  httpSettings.apiKey = () => 'sk_live_iso';
  httpSettings.apiSecret = () => 'secret_iso';
  httpSettings.baseUrl = () => 'https://provider.example';
  httpSettings.ratePerMin = () => 24;
  let publicRefused = 0;
  for (let i = 0; i < 40; i++) {
    try {
      await providerRequest('POST', `/quote/${i}`, '{}');
    } catch (e) {
      if (e instanceof ProviderError && e.outcome === 'not_sent') publicRefused++;
      else throw e;
    }
  }
  let fulfilRefused = 0;
  for (let i = 0; i < 6; i++) {
    try {
      await inLane('fulfil', () => providerRequest('POST', `/issue/${i}`, '{}'));
    } catch (e) {
      if (e instanceof ProviderError && e.outcome === 'not_sent') fulfilRefused++;
      else throw e;
    }
  }
  console.log(
    `[skeptic provider] budget 24/min: public flood of 40 -> ${40 - publicRefused} sent, ${publicRefused} refused; 6 issue calls -> ${fulfilRefused} refused; ${sent} reached the Provider`,
  );
  expect(publicRefused).toBeGreaterThan(0);
  expect(fulfilRefused).toBe(0);
});

test('skeptic / r1b-ops-06: a public quote flood cannot spend the shared Relay key; settlement status reads still go out', async () => {
  let upstream = 0;
  const fake = async (url: string) => {
    upstream++;
    await Bun.sleep(1);
    if (url.includes('/intents/status')) return new Response('{"status":"pending"}', { status: 200 });
    return new Response('{"message":"poc"}', { status: 400 });
  };
  if (real.relayTransport) relayX.transport = fake;
  else relayDeps.fetch = fake as typeof relayDeps.fetch;
  let refused = 0;
  for (let i = 0; i < 200; i++) {
    try {
      await quoteRelay({
        user: '0x0000000000000000000000000000000000000001',
        recipient: '0x0000000000000000000000000000000000000002',
        originChainId: 8453,
        originCurrency: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        destChainId: 4663,
        destCurrency: '0x0000000000000000000000000000000000000003',
        outUnits: 1_000_000n,
      });
    } catch (e) {
      if (String((e as Error).message).includes('Too many')) refused++;
    }
  }
  const quoteCalls = upstream;
  const states: string[] = [];
  for (let i = 0; i < 10; i++) states.push(await inLane('fulfil', () => relayRequestStatus(`0x${i}`)));
  const perMin = config.RELAY_RATE_PER_MIN ?? Number.POSITIVE_INFINITY;
  console.log(
    `[skeptic relay] 200 public quotes -> ${quoteCalls} reached Relay, ${refused} refused here; 10 settlement status reads -> ${states.filter((s) => s === 'pending').length} answered (budget ${perMin}/min)`,
  );
  expect(quoteCalls).toBeLessThan(200);
  expect(states.every((s) => s === 'pending')).toBe(true);
});

// ---------- r1b-ops-01: a failed advance never absorbs the next sweep (fixed in 8921918; kept) ----------

test('r1b-ops-01: an order whose advance failed 3 times (a short DB blip) is advanced again by the next sweep', async () => {
  const q = moneyQueue();
  await q.obliterate({ force: true });
  const conn = createRedis();
  let dbDown = true;
  let runs = 0;
  let afterRecovery = 0;
  const worker = new Worker(
    q.name,
    async () => {
      runs++;
      if (dbDown) throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
      afterRecovery++;
      return 'advanced';
    },
    { connection: conn, prefix: 'kestrel', concurrency: 4 },
  );
  try {
    const orderId = 'ord_iso_stuck';
    await W.enqueueAdvance(orderId);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && (await q.getJobState(`adv-${orderId}`)) !== 'failed')
      await Bun.sleep(100);
    expect(runs).toBe(3);
    dbDown = false;
    await W.enqueueAdvance(orderId); // what the next sweep does
    const until = Date.now() + 5000;
    while (Date.now() < until && afterRecovery === 0) await Bun.sleep(50);
    console.log(`[r1b-ops-01] runs=${runs} afterRecovery=${afterRecovery}`);
    expect(afterRecovery).toBe(1);
  } finally {
    await worker.close();
    await q.obliterate({ force: true });
    await conn.quit();
  }
}, 30_000);

// ---------- deploy: the pre-split queue's schedulers are removed, its jobs moved ----------

test('deploy: old repeat jobs on kestrel:orders are removed at boot and waiting jobs move; no duplicates after restarts', async () => {
  const old = new Queue('orders', { connection: getRedis(), prefix: 'kestrel' });
  for (const q of ['orders', 'money', 'webhooks', 'topups'])
    await new Queue(q, { connection: getRedis(), prefix: 'kestrel' }).obliterate({ force: true });
  for (const [id, name, every] of [
    ['orders-sweep', 'sweep', 10_000],
    ['orders-provider-events', 'provider-events', 5_000],
    ['orders-topups', 'topups', 15_000],
    ['webhooks-sweep', 'webhook:sweep', 60_000],
  ] as const)
    await old.upsertJobScheduler(id, { every }, { name });
  await old.add('webhook:emit', { eventId: 'evt_x' }, { jobId: 'whe-evt_x', delay: 60_000 });
  await old.add('advance', { orderId: 'ord_moved' }, { jobId: 'adv-ord_moved', delay: 60_000 });
  const repeat = (q: string) => getRedis().zrange(`kestrel:${q}:repeat`, '0', '-1');
  for (let boot = 0; boot < 2; boot++) {
    const w = await W.startOrderWorker();
    await w.close();
  }
  const legacy = await repeat('orders');
  const all = [...(await repeat('money')), ...(await repeat('webhooks')), ...(await repeat('topups'))];
  const money = new Queue('money', { connection: getRedis(), prefix: 'kestrel' });
  const hooks = new Queue('webhooks', { connection: getRedis(), prefix: 'kestrel' });
  console.log(
    `[deploy] legacy schedulers left: [${legacy.join(', ')}]; new: [${all.sort().join(', ')}]; moved: advance=${!!(await money.getJob('adv-ord_moved'))} emit=${!!(await hooks.getJob('whe-evt_x'))}`,
  );
  expect(legacy).toEqual([]);
  expect(new Set(all).size).toBe(all.length);
  expect(await money.getJob('adv-ord_moved')).toBeTruthy();
  expect(await hooks.getJob('whe-evt_x')).toBeTruthy();
  expect(await old.getJob('adv-ord_moved')).toBeFalsy();
  for (const q of ['orders', 'money', 'webhooks', 'topups'])
    await new Queue(q, { connection: getRedis(), prefix: 'kestrel' }).obliterate({ force: true });
}, 30_000);

// ---------- the exhausted-job alert works on the money queue ----------

test('alerting: an advance that used all its attempts on the money queue posts the critical alert', async () => {
  for (const q of ['orders', 'money', 'webhooks', 'topups'])
    await new Queue(q, { connection: getRedis(), prefix: 'kestrel' }).obliterate({ force: true });
  const posts: string[] = [];
  alertSettings.url = 'https://alerts.example.test/iso';
  alertSettings.fetch = async (_u, init) => {
    posts.push(String(init.body));
    return new Response('ok');
  };
  const md = workerX.moneyDeps as Loose | undefined;
  const savedAdvance = md?.advance;
  if (md) md.advance = async () => Promise.reject(new Error('connect ECONNREFUSED'));
  const qs = (await import('../../lib/queue')) as Loose;
  const savedBackoff = qs.queueSettings?.backoffMs;
  if (qs.queueSettings) qs.queueSettings.backoffMs = 50;
  await W.closeOrdersQueue();
  const w = await W.startOrderWorker();
  try {
    for (const each of Object.values((w as Loose).workers ?? { money: w.worker }))
      alertOnExhaustedJobs(each as Worker);
    await W.enqueueAdvance('ord_iso_exhausted');
    const deadline = Date.now() + 10_000;
    while (!posts.some((p) => p.includes('ord_iso_exhausted')) && Date.now() < deadline) await Bun.sleep(50);
    console.log(`[alerting] posts: ${posts.filter((p) => p.includes('ord_iso_exhausted')).length}`);
    expect(posts.some((p) => p.includes('Order job failed 3 times: advance for ord_iso_exhausted'))).toBe(
      true,
    );
  } finally {
    await w.close();
    if (md) md.advance = savedAdvance;
    if (qs.queueSettings) qs.queueSettings.backoffMs = savedBackoff;
    await W.closeOrdersQueue();
    for (const q of ['orders', 'money', 'webhooks', 'topups'])
      await new Queue(q, { connection: getRedis(), prefix: 'kestrel' }).obliterate({ force: true });
  }
}, 30_000);

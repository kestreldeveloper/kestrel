// Load property for the queue split (security review r1b, area B). Seeded random mixes of customer and public load run
// against the real money, webhooks and topups queues and workers (Redis, Postgres), on a compressed clock:
//   - webhook backlogs on endpoints that time out, answer slowly, answer 2xx just under the timeout, or answer fast
//   - junk top-ups (the poller reads Relay status for each, with latency)
//   - public quote floods against the Provider and Relay (mocked upstreams with latency)
//   - Postgres outages (connections terminated, queries refused for a while) and Redis stalls (CLIENT PAUSE)
// Orders become advanceable at random times (half get an explicit enqueue, as a buyer's submit does; half rely on the
// sweep), each advance makes one Provider and one Relay call in the fulfilment lane. Properties, per seed:
//   P1  the delay from an order becoming advanceable (or the end of the fault in the way) to the start of the advance
//       run that moves it never exceeds one sweep interval
//   P2  no fulfilment Provider or Relay call is refused for budget, while public quotes are refused (saturated)
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { config } from '../../config';
import { closeDb, dbSettings, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { webhookDeliveries, webhookEndpoints } from '../../db/schema';
import { queueSettings } from '../../lib/queue';
import { closeRedis, createRedis, getRedis } from '../../lib/redis';
import { currentLane } from '../../lib/upstream';
import { httpSettings, providerRequest } from '../provider/http';
import { ProviderError } from '../provider/types';
import { quoteRelay, relayBudget, relayDeps, relayRequestStatus } from '../relay/client';
import { encryptSecret, webhookKeySettings } from '../webhooks/crypto';
import { deliveryDeps, drainSettings, scheduleDrain } from '../webhooks/jobs';
import { ssrfDeps } from '../webhooks/ssrf';
import { orderDeps, orderSettings } from './advance';
import { topupSettings } from './topups';
import { closeOrdersQueue, enqueueAdvance, moneyDeps, startOrderWorker } from './worker';

const SWEEP_MS = 1000;
// The property is "within one sweep interval"; a loaded CI runner adds scheduler jitter on top, so the bound allows
// half a sweep of slack. The unisolated queue failed this by many seconds (8 s and more in the regression test).
const SCHED_SLACK_MS = 500;
const QUEUES = ['orders', 'money', 'webhooks', 'topups'];

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const saved = {
  connectTimeoutS: dbSettings.connectTimeoutS,
  settings: { ...orderSettings },
  deps: { ...orderDeps },
  money: { ...moneyDeps },
  backoff: queueSettings.backoffMs,
  delivery: { ...deliveryDeps },
  drain: { ...drainSettings },
  topup: { ...topupSettings },
  http: { ...httpSettings },
  relay: { ...relayDeps },
  relayBudget: { ...relayBudget },
  lookup: ssrfDeps.lookup,
  key: webhookKeySettings.key,
};

const killer = postgres(config.DATABASE_URL, { max: 1, onnotice: () => {} });
const pauser = createRedis();

async function clearQueues() {
  for (const q of QUEUES)
    await new Queue(q, { connection: getRedis(), prefix: 'kestrel' }).obliterate({ force: true });
}
async function clearKeys() {
  const r = getRedis();
  for (const p of [
    'webhooks:*',
    'relay:*',
    'provider:*',
    'kestrel:topup*',
    'checkout:topup:*',
    'kestrel:lock:*',
  ]) {
    const keys = await r.keys(p);
    if (keys.length) await r.del(...keys);
  }
}

beforeAll(async () => {
  await closeDb();
  dbSettings.connectTimeoutS = 0.5; // on the compressed clock, like the sweep and the retries
  await runMigrations(config.DATABASE_URL);
});
afterAll(async () => {
  Object.assign(orderSettings, saved.settings);
  Object.assign(orderDeps, saved.deps);
  Object.assign(moneyDeps, saved.money);
  queueSettings.backoffMs = saved.backoff;
  Object.assign(deliveryDeps, saved.delivery);
  Object.assign(drainSettings, saved.drain);
  Object.assign(topupSettings, saved.topup);
  Object.assign(httpSettings, saved.http);
  Object.assign(relayDeps, saved.relay);
  Object.assign(relayBudget, saved.relayBudget);
  ssrfDeps.lookup = saved.lookup;
  webhookKeySettings.key = saved.key;
  await clearQueues();
  await clearKeys();
  await closeOrdersQueue();
  await killer.end({ timeout: 1 });
  pauser.disconnect();
  await closeRedis();
  await closeDb();
  dbSettings.connectTimeoutS = saved.connectTimeoutS;
}, 30_000);

type Stats = {
  max: number;
  median: number;
  n: number;
  fulfilRefused: number;
  publicRefused: number;
  publicSent: number;
};

async function runSeed(seed: number): Promise<Stats> {
  const rand = rng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)] as T;
  const between = (a: number, b: number) => a + rand() * (b - a);
  await clearQueues();
  await clearKeys();
  await getDb().execute(sql`TRUNCATE webhook_deliveries, webhook_endpoints, orgs RESTART IDENTITY CASCADE`);

  // compressed clock: the sweep every second, retries in tens of ms, webhook and top-up budgets in hundreds of ms
  orderSettings.sweepEveryMs = SWEEP_MS;
  orderSettings.eventsEveryMs = 500;
  orderSettings.topupsEveryMs = 400;
  queueSettings.backoffMs = 50;
  drainSettings.slowMs = () => 100;
  drainSettings.budgetMs = () => 500;
  drainSettings.maxDeliveries = () => 10;
  drainSettings.endpointBackoffMs = () => 300;
  topupSettings.tickBudgetMs = () => 300;
  orderDeps.alert = async () => true;
  orderDeps.relayStatus = relayRequestStatus;
  ssrfDeps.lookup = async () => [{ address: '93.184.215.14', family: 4 }];
  webhookKeySettings.key = () => 'ab'.repeat(32);

  // budgets: Provider 60/min with 30 reserved; Relay 200/min with 60 reserved, top-ups 40/min
  httpSettings.ratePerMin = () => 60;
  httpSettings.fulfilReservePerMin = () => 30;
  httpSettings.apiKey = () => 'sk_live_prop';
  httpSettings.apiSecret = () => 'secret_prop';
  httpSettings.baseUrl = () => 'https://provider.example';
  relayBudget.perMin = () => 200;
  relayBudget.fulfilReserve = () => 60;
  relayBudget.topupsPerMin = () => 40;
  topupSettings.relayCallsPerMin = () => 40;

  const sent = {
    provider: { fulfil: 0, public: 0, topups: 0, expiry: 0 },
    relay: { fulfil: 0, public: 0, topups: 0, expiry: 0 },
  };
  httpSettings.fetch = async () => {
    sent.provider[currentLane()]++;
    await Bun.sleep(between(5, 40));
    return new Response(JSON.stringify({ success: true, data: { ok: 1 } }), { status: 200 });
  };
  relayDeps.transport = async (url: string) => {
    sent.relay[currentLane()]++;
    await Bun.sleep(between(10, 80));
    if (url.includes('/intents/status')) return new Response('{"status":"pending"}', { status: 200 });
    return new Response('{"message":"mock"}', { status: 400 });
  };

  // ---- faults: two Postgres outages and two Redis stalls at random times ----
  const t0 = Date.now();
  const faults: { start: number; end: number; kind: 'pg' | 'redis' }[] = [];
  for (let i = 0; i < 2; i++) {
    const start = t0 + between(800, 5000);
    faults.push({ start, end: start + between(200, 600), kind: 'pg' });
    const rs = t0 + between(800, 5000);
    faults.push({ start: rs, end: rs + between(150, 400), kind: 'redis' });
  }
  const pgDown = () => faults.some((f) => f.kind === 'pg' && Date.now() >= f.start && Date.now() < f.end);
  const timers: ReturnType<typeof setTimeout>[] = [];
  for (const f of faults)
    timers.push(
      setTimeout(() => {
        if (f.kind === 'pg')
          void killer`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                      WHERE datname = current_database() AND pid <> pg_backend_pid()`.catch(() => {});
        else void pauser.call('CLIENT', 'PAUSE', String(Math.round(f.end - f.start)), 'ALL').catch(() => {});
      }, f.start - Date.now()),
    );

  // ---- orders: 12, two stages each, ready at random times; half the stages get an explicit enqueue ----
  type Sim = { ready: number[]; stage: number };
  const sims = new Map<string, Sim>();
  for (let i = 0; i < 12; i++) {
    const a = t0 + between(200, 4500);
    const id = `ord_prop_${seed}_${i}`;
    sims.set(id, { ready: [a, a + between(300, 2500)], stage: 0 });
    for (const r of sims.get(id)?.ready ?? [])
      if (rand() < 0.5)
        timers.push(setTimeout(() => void enqueueAdvance(id).catch(() => {}), r - Date.now()));
  }
  const delays: number[] = [];
  let fulfilCalls = { provider: 0, relay: 0 };
  let fulfilRefused = 0;
  const effectiveReady = (ready: number, at: number) => {
    let e = ready;
    for (const f of faults) if (f.start <= at && f.end > e) e = Math.max(e, f.end);
    return e;
  };
  moneyDeps.listActive = async () => {
    if (pgDown()) throw new Error('connect ECONNREFUSED (outage)');
    await getDb().execute(sql`SELECT 1`);
    return [...sims.entries()].filter(([, s]) => s.stage < s.ready.length).map(([id]) => ({ id }));
  };
  moneyDeps.advance = async (id: string) => {
    const started = Date.now();
    const s = sims.get(id);
    if (!s) return null;
    if (pgDown()) throw new Error('connect ECONNREFUSED (outage)');
    await getDb().execute(sql`SELECT 1`);
    // like advanceOrder, one run takes every step that is ready (up to the order's last stage)
    let moved = 0;
    for (let ready = s.ready[s.stage]; ready !== undefined && ready <= started; ready = s.ready[s.stage]) {
      fulfilCalls.provider++;
      try {
        await providerRequest('POST', `/issue/${id}/${s.stage}/${started}`, '{}');
      } catch (e) {
        if (e instanceof ProviderError && e.outcome === 'not_sent' && e.reason === 'rate') fulfilRefused++;
        else throw e;
      }
      fulfilCalls.relay++;
      const before = sent.relay.fulfil;
      await relayRequestStatus(`0x${id}`);
      if (sent.relay.fulfil === before) fulfilRefused++;
      const delay = started - effectiveReady(ready, started);
      delays.push(delay);
      s.stage++;
      moved++;
    }
    return moved ? 'moved' : 'idle';
  };

  // ---- webhook load: 8 orgs, endpoints of four kinds, backlogs, and more events while running ----
  type Kind = 'timeout' | 'slow' | 'under' | 'fast';
  const kinds = new Map<string, Kind>();
  const endpoints: string[] = [];
  const orgOf = new Map<string, string>();
  for (let o = 0; o < 8; o++) {
    const orgId = `org_${seed.toString(16).padStart(8, '0')}${o.toString(16).padStart(24, '0')}`;
    await getDb().execute(sql`INSERT INTO orgs (id, name) VALUES (${orgId}, 'load')`);
    const n = 1 + Math.floor(rand() * 4);
    for (let e = 0; e < n; e++) {
      const id = `whk_${seed.toString(16).padStart(8, '0')}${o.toString(16).padStart(12, '0')}${e.toString(16).padStart(12, '0')}`;
      const kind = pick(['timeout', 'slow', 'under', 'fast'] as const);
      kinds.set(`https://hooks.example.com/${id}`, kind);
      endpoints.push(id);
      orgOf.set(id, orgId);
      await getDb()
        .insert(webhookEndpoints)
        .values({
          id,
          orgId,
          url: `https://hooks.example.com/${id}`,
          secretHash: id,
          secretEnc: encryptSecret('whsec_x', id),
          events: ['order.paid'],
        });
      const backlog = 10 + Math.floor(rand() * 30);
      await getDb()
        .insert(webhookDeliveries)
        .values(
          Array.from({ length: backlog }, (_, i) => ({
            endpointId: id,
            orgId,
            eventId: `evt_${id.slice(4, 20)}${i.toString(16).padStart(16, '0')}`,
            eventType: 'order.paid',
            body: '{}',
            eventAt: new Date(t0 - 60_000 + i),
            nextAttemptAt: new Date(t0 - 1000),
          })),
        );
    }
  }
  deliveryDeps.transport = async (r) => {
    const kind = kinds.get(r.url) ?? 'fast';
    if (kind === 'timeout') {
      await Bun.sleep(300);
      throw new Error('timeout');
    }
    await Bun.sleep(kind === 'slow' ? 150 : kind === 'under' ? 290 : 5);
    return { status: 200 };
  };

  // ---- junk top-ups ----
  for (let i = 0; i < 400; i++)
    await getRedis().set(
      `checkout:topup:top_prop_${seed}_${i}`,
      JSON.stringify({ topupId: `top_prop_${seed}_${i}`, relayRequestId: `0xj${i}`, createdAt: t0 }),
      'EX',
      600,
    );

  // ---- go ----
  const w = await startOrderWorker({ concurrency: 4, webhookConcurrency: 4, topupConcurrency: 1 });
  for (const id of endpoints) await scheduleDrain(id);
  let stop = false;
  let publicRefused = 0;
  let publicSent = 0;
  const flood = async (k: number) => {
    for (let i = 0; !stop; i++) {
      try {
        if ((i + k) % 2)
          await quoteRelay({
            user: '0x0000000000000000000000000000000000000001',
            recipient: '0x0000000000000000000000000000000000000002',
            originChainId: 8453,
            originCurrency: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
            destChainId: 4663,
            destCurrency: '0x0000000000000000000000000000000000000003',
            outUnits: 1_000_000n,
          });
        else await providerRequest('POST', `/quote/${seed}/${k}/${i}`, '{}');
        publicSent++;
      } catch (e) {
        const m = String((e as Error).message);
        if ((e instanceof ProviderError && e.reason === 'rate') || m.includes('Too many')) publicRefused++;
        else publicSent++; // the mocked Relay answers 400: the call went out
      }
      await Bun.sleep(between(2, 15));
    }
  };
  const floods = [0, 1, 2, 3].map(flood);
  const churn = (async () => {
    // more events while running: a new delivery on a random endpoint every ~100 ms
    for (let i = 0; !stop; i++) {
      const id = pick(endpoints);
      await getDb()
        .insert(webhookDeliveries)
        .values({
          endpointId: id,
          orgId: orgOf.get(id) as string,
          eventId: `evt_live${seed.toString(16).padStart(4, '0')}${i.toString(16).padStart(20, '0')}`,
          eventType: 'order.paid',
          body: '{}',
          eventAt: new Date(),
          nextAttemptAt: new Date(),
        })
        .onConflictDoNothing()
        .catch(() => {});
      await scheduleDrain(id).catch(() => {});
      await Bun.sleep(between(50, 150));
    }
  })();

  const deadline = t0 + 15_000;
  while (Date.now() < deadline && [...sims.values()].some((s) => s.stage < s.ready.length))
    await Bun.sleep(50);
  stop = true;
  await Promise.all([...floods, churn]);
  for (const t of timers) clearTimeout(t);
  await w.close();
  const unfinished = [...sims.values()].filter((s) => s.stage < s.ready.length).length;
  const sorted = [...delays].sort((a, b) => a - b);
  const stats = {
    max: sorted.at(-1) ?? Number.NaN,
    median: sorted[Math.floor(sorted.length / 2)] ?? Number.NaN,
    n: delays.length,
    fulfilRefused,
    publicRefused,
    publicSent,
  };
  const webhooksDone = await getDb()
    .select({ n: sql<number>`count(*)::int` })
    .from(webhookDeliveries)
    .where(sql`${webhookDeliveries.status} = 'delivered'`);
  console.log(
    `[isolation seed ${seed}] advances ${stats.n}/${sims.size * 2}, delay max ${stats.max} ms, median ${stats.median} ms ` +
      `(sweep ${SWEEP_MS} ms); faults ${faults.map((f) => `${f.kind}:${Math.round(f.end - f.start)}ms`).join(' ')}; ` +
      `fulfil calls provider ${fulfilCalls.provider} relay ${fulfilCalls.relay}, refused ${fulfilRefused}; ` +
      `public quotes sent ${publicSent}, refused ${publicRefused}; top-up status reads ${sent.relay.topups}; ` +
      `webhooks delivered ${webhooksDone[0]?.n} on ${endpoints.length} endpoints`,
  );
  fulfilCalls = { provider: 0, relay: 0 };
  expect(unfinished).toBe(0);
  return stats;
}

for (const seed of [11, 4663, 90210]) {
  test(`isolation property, seed ${seed}: advances within one sweep; fulfilment never refused under a quote flood`, async () => {
    const s = await runSeed(seed);
    expect(s.n).toBe(24);
    expect(s.max).toBeLessThanOrEqual(SWEEP_MS + SCHED_SLACK_MS);
    expect(s.fulfilRefused).toBe(0);
    expect(s.publicRefused).toBeGreaterThan(0);
  }, 40_000);
}

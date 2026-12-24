import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import {
  apiKeys,
  auditLog,
  builtOps,
  orders,
  orgMembers,
  orgPolicies,
  orgs,
  webhookEndpoints,
} from '../../db/schema';
import { environmentSettings, type KestrelEnv } from '../../lib/environment';
import { closeRedis, getRedis } from '../../lib/redis';
import { type ApiScope, authenticateKey, createApiKey } from '../orgs/apikeys';
import { relayDeps } from '../relay/client';
import { type EmitJob, WEBHOOK_EVENTS, webhookDeps } from '../webhooks/events';
import { TEST_KEY_LIMITS } from './routes';
import { createSandboxOrder } from './service';

// The developer sandbox: its key format, the refusal of the other environment's keys at every place that reads a
// Bearer key, and the simulated order walk. Each environment has its own app, as it has its own process in production.
const realEnv = environmentSettings.env;
const realRelayFetch = relayDeps.fetch;
const realEnqueue = webhookDeps.enqueue;
let events: string[] = [];
const as = (env: KestrelEnv) => {
  environmentSettings.env = () => env;
};
const appIn = (env: KestrelEnv) => {
  as(env);
  return createApp();
};
const sandboxApp = appIn('sandbox');
const liveApp = appIn('live');
as(realEnv());

// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely in tests
type Body = Record<string, any>;
async function call(app: typeof liveApp, method: string, path: string, key?: string, body?: unknown) {
  const r = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Body };
}

const ORG = 'org_00000000000000000000000000000001';
const OTHER_ORG = 'org_00000000000000000000000000000002';
const SCOPES: ApiScope[] = ['orders:read', 'orders:write'];

async function newKey(orgId = ORG, scopes = SCOPES): Promise<string> {
  await getDb().insert(orgs).values({ id: orgId, name: 'Sandbox Co' }).onConflictDoNothing();
  // as on the live API, an org orders nothing until its owner has set a policy
  await getDb().insert(orgPolicies).values({ orgId }).onConflictDoNothing();
  const ownerId = `mem_${orgId.slice(4)}`;
  await getDb()
    .insert(orgMembers)
    .values({ id: ownerId, orgId, role: 'owner', label: 'owner' })
    .onConflictDoNothing();
  return (await createApiKey({ orgId, name: 'dev', scopes, rateLimitPerMin: 600, createdBy: ownerId })).key;
}
const ORDER = {
  buyer: '0x1111111111111111111111111111111111111111',
  productId: 'visa-us-virtual',
  amountUsd: '50',
  recipientEmail: 'pat@example.com',
};
const create = (key: string, extra: Body = {}) =>
  call(sandboxApp, 'POST', '/v1/sandbox/orders', key, { ...ORDER, ...extra });
const move = (key: string, id: string, step: string) =>
  call(sandboxApp, 'POST', `/v1/sandbox/orders/${id}/move`, key, { step });

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE approvals, approval_requests, api_keys, webhook_deliveries, webhook_endpoints, org_orders,
        org_policies, org_members, orgs, audit_log, ledger_entries, cards, provider_events, built_ops, orders
        RESTART IDENTITY CASCADE`,
  );
  const redis = getRedis();
  for (const pattern of ['rl:*', 'orgs:*', 'provider:*', 'idem:*']) {
    const keys = await redis.keys(pattern);
    if (keys.length) await redis.del(...keys);
  }
  events = [];
  webhookDeps.enqueue = async (_name, data) => {
    events.push((data as EmitJob).type);
  };
  relayDeps.fetch = async () => {
    throw new Error('the sandbox must never call Relay');
  };
});
afterEach(() => {
  environmentSettings.env = realEnv;
  relayDeps.fetch = realRelayFetch;
  webhookDeps.enqueue = realEnqueue;
});
afterAll(async () => {
  await closeRedis();
  await closeDb();
});

describe('keys', () => {
  test('a sandbox key is kst_test_ with 8 secret characters in its stored prefix; a live key is unchanged', async () => {
    as('sandbox');
    const test_ = await newKey();
    expect(test_).toMatch(/^kst_test_[A-Za-z0-9_-]{40}$/);
    expect((await authenticateKey(test_))?.orgId).toBe(ORG);
    as('live');
    const live = await newKey();
    expect(live).toMatch(/^kst_[A-Za-z0-9_-]{40}$/);
    expect((await authenticateKey(live))?.orgId).toBe(ORG);
    const prefixes = (await getDb().select().from(apiKeys)).map((k) => k.prefix);
    expect(prefixes.sort()).toEqual([live.slice(0, 12), test_.slice(0, 17)].sort());
  });

  test('a live key whose secret happens to begin test_ is still a live key', async () => {
    const lookalike = `kst_test_${'a'.repeat(35)}`;
    as('live');
    expect(await authenticateKey(lookalike)).toBeNull();
    as('sandbox');
    await expect(authenticateKey(lookalike)).rejects.toThrow('This is a live API key');
  });

  // every parser of a Bearer key: orgs, batches, webhooks and the ledger, plus the sandbox routes themselves
  const paths: [string, string][] = [
    ['GET', `/v1/orgs/${ORG}/orders`],
    ['GET', `/v1/orgs/${ORG}/batches`],
    ['GET', `/v1/orgs/${ORG}/webhooks`],
    ['GET', `/v1/ledger?orgId=${ORG}`],
    ['POST', `/v1/orgs/${ORG}/checkout/quote`],
  ];
  test.each(paths)(
    '%s %s: the live API refuses a sandbox key, known or not, with one answer',
    async (m, p) => {
      as('sandbox');
      const real = await newKey();
      as('live');
      const body = m === 'POST' ? {} : undefined;
      const known = await call(liveApp, m, p, real, body);
      const unknown = await call(liveApp, m, p, `kst_test_${'x'.repeat(40)}`, body);
      expect(known.status).toBe(401);
      expect(known.body.error.message).toContain('sandbox API key');
      expect({ ...unknown.body.error, requestId: 0 }).toEqual({ ...known.body.error, requestId: 0 });
      expect(unknown.status).toBe(401);
    },
  );
  const sandboxPaths: [string, string][] = [
    ...paths.filter(([m]) => m === 'GET'),
    ['POST', '/v1/sandbox/orders'],
    ['GET', '/v1/sandbox/orders/ord_x'],
  ];
  test.each(sandboxPaths)(
    '%s %s: the sandbox refuses a live key, known or not, with one answer',
    async (m, p) => {
      as('live');
      const real = await newKey();
      as('sandbox');
      const body = m === 'POST' ? {} : undefined;
      const known = await call(sandboxApp, m, p, real, body);
      const unknown = await call(sandboxApp, m, p, `kst_${'x'.repeat(40)}`, body);
      expect(known.status).toBe(401);
      expect(known.body.error.message).toContain('live API key');
      expect({ ...unknown.body.error, requestId: 0 }).toEqual({ ...known.body.error, requestId: 0 });
      expect(unknown.status).toBe(401);
    },
  );
});

describe('a first test key', () => {
  const ask = (app: typeof liveApp, body: unknown = { name: 'My app' }) =>
    call(app, 'POST', '/v1/sandbox/keys', undefined, body);

  test('one call gives a key that places and moves an order in its own organization', async () => {
    as('sandbox');
    const made = await ask(sandboxApp);
    expect(made.status).toBe(201);
    expect(made.body.key).toMatch(/^kst_test_[A-Za-z0-9_-]{40}$/);
    const order = await create(made.body.key);
    expect(order.status).toBe(201);
    expect((await move(made.body.key, order.body.orderId, 'pay')).body.status).toBe('fulfilled');
    // another caller's key belongs to another organization and cannot see it
    const other = await ask(sandboxApp);
    expect(other.body.orgId).not.toBe(made.body.orgId);
    expect(
      (await call(sandboxApp, 'GET', `/v1/sandbox/orders/${order.body.orderId}`, other.body.key)).status,
    ).toBe(404);
  });

  test('the live API has no such route, and nothing is made there', async () => {
    as('live');
    expect((await ask(liveApp)).status).toBe(404);
    expect(await getDb().select().from(apiKeys)).toHaveLength(0);
  });

  test('a bad name is refused, and so is one key too many from a network', async () => {
    as('sandbox');
    for (const bad of [{}, { name: ' ' }, { name: 'x'.repeat(81) }, { name: 'a', scopes: [] }])
      expect((await ask(sandboxApp, bad)).status).toBe(400);
    for (let i = 0; i < TEST_KEY_LIMITS.perNetwork; i++) expect((await ask(sandboxApp)).status).toBe(201);
    expect((await ask(sandboxApp)).status).toBe(429);
    expect(await getDb().select().from(apiKeys)).toHaveLength(TEST_KEY_LIMITS.perNetwork);
  });
});

describe('simulated orders', () => {
  test('pay, then deliver: the order is fulfilled, the webhooks fire, and no chain payment is claimed', async () => {
    as('sandbox');
    const key = await newKey();
    await getDb()
      .insert(webhookEndpoints)
      .values({
        id: 'whk_1',
        orgId: ORG,
        url: 'https://hooks.example.com',
        secretHash: 'x',
        secretEnc: 'x',
        events: [...WEBHOOK_EVENTS],
      });
    const made = await create(key, { memo: 'team lunch' });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ simulated: true, status: 'built', card: null });
    expect(made.body.calls).toBeUndefined();
    const id = made.body.orderId as string;

    const paid = await move(key, id, 'pay');
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({ status: 'fulfilled', card: { status: 'pending' } });
    const done = await move(key, id, 'deliver');
    expect(done.body.card.status).toBe('delivered');
    expect(done.body.card.last4).toMatch(/^\d{4}$/);
    expect((await call(sandboxApp, 'GET', `/v1/sandbox/orders/${id}`, key)).body).toEqual(done.body);
    // the public order route does not: this order is read with a key of its organization
    expect((await call(sandboxApp, 'GET', `/v1/checkout/${id}`)).status).toBe(404);
    // the normal org routes show it too
    const listed = await call(sandboxApp, 'GET', `/v1/orgs/${ORG}/orders`, key);
    expect(listed.body.orders.map((o: Body) => o.orderId)).toEqual([id]);

    const [row] = await getDb().select().from(orders).where(eq(orders.id, id));
    expect(row).toMatchObject({ originChain: 46630, txHash: null, orgId: ORG });
    expect(await getDb().select().from(builtOps)).toHaveLength(0);
    const log = await getDb().select().from(auditLog).where(eq(auditLog.orderId, id));
    const chainSteps = log.filter((l) => l.toStatus === 'landed' || l.toStatus === 'bridged');
    expect(chainSteps).toHaveLength(2);
    for (const s of chainSteps) expect(s.detail).toMatchObject({ simulated: true });
    expect(events).toEqual(['order.paid', 'card.delivered']);
    // each step once
    expect((await move(key, id, 'pay')).status).toBe(409);
    expect((await move(key, id, 'deliver')).status).toBe(409);
  });

  test('fail before payment goes to review; fail after it fails the card', async () => {
    as('sandbox');
    const key = await newKey();
    const a = (await create(key)).body.orderId as string;
    expect((await move(key, a, 'deliver')).status).toBe(409);
    expect((await move(key, a, 'fail')).body).toMatchObject({ status: 'review', card: null });
    const b = (await create(key)).body.orderId as string;
    await move(key, b, 'pay');
    expect((await move(key, b, 'fail')).body.card.status).toBe('failed');
  });

  test('an unpaid order past its invoice cannot be paid and leaves the budget', async () => {
    as('sandbox');
    const key = await newKey();
    const id = (await create(key)).body.orderId as string;
    await getDb()
      .update(orders)
      .set({ invoiceExpiresAt: new Date(0) })
      .where(eq(orders.id, id));
    await create(key);
    expect((await call(sandboxApp, 'GET', `/v1/sandbox/orders/${id}`, key)).body.status).toBe('expired');
  });

  test('the org policy still applies', async () => {
    as('sandbox');
    const key = await newKey();
    await getDb()
      .update(orgPolicies)
      .set({ maxPerCardMicros: 20_000_000n })
      .where(eq(orgPolicies.orgId, ORG));
    const r = await create(key);
    expect(r.status).toBe(403);
    expect(await getDb().select().from(orders)).toHaveLength(0);
  });

  test('another org, a missing scope and an order not made here are refused', async () => {
    as('sandbox');
    const key = await newKey();
    const id = (await create(key)).body.orderId as string;
    const other = await newKey(OTHER_ORG);
    expect((await call(sandboxApp, 'GET', `/v1/sandbox/orders/${id}`, other)).status).toBe(404);
    expect((await move(other, id, 'pay')).status).toBe(404);
    const reader = await newKey(ORG, ['orders:read']);
    expect((await create(reader)).status).toBe(403);
    expect((await move(reader, id, 'pay')).status).toBe(403);
    await getDb()
      .update(orders)
      .set({ relayRequestId: `0x${'ab'.repeat(32)}` })
      .where(eq(orders.id, id));
    expect((await move(key, id, 'pay')).status).toBe(404);
  });
});

describe('the two environments stay apart', () => {
  test('the live API has no sandbox route, and the service refuses even when called directly', async () => {
    as('live');
    const key = await newKey();
    expect(liveApp.routes.filter((r) => r.path.includes('sandbox'))).toHaveLength(0);
    for (const [m, p] of [
      ['POST', '/v1/sandbox/orders'],
      ['POST', '/v1/sandbox/orders/ord_x/move'],
      ['GET', '/v1/sandbox/orders/ord_x'],
    ] as const) {
      const r = await call(liveApp, m, p, key, m === 'POST' ? ORDER : undefined);
      expect([r.status, r.body.error.message]).toEqual([404, 'Not found']);
    }
    await expect(
      createSandboxOrder({
        orgId: ORG,
        memberId: 'mem_x',
        buyer: '0x1111111111111111111111111111111111111111',
        productId: 'visa-us-virtual',
        amountMicros: 50_000_000n,
        recipientEmail: 'pat@example.com',
      }),
    ).rejects.toThrow('Not found');
  });

  test('the sandbox builds no real payment: every route that returns calls to sign is refused', async () => {
    as('sandbox');
    const key = await newKey();
    for (const p of [
      '/v1/checkout/quote',
      '/v1/checkout/ord_x/topup',
      '/v1/topup/quote',
      `/v1/orgs/${ORG}/checkout/quote`,
      `/v1/orgs/${ORG}/batches/bat_x/pay`,
    ]) {
      const r = await call(sandboxApp, 'POST', p, key, ORDER);
      expect(r.status).toBe(409);
      expect(r.body.error.message).toContain('/v1/sandbox/orders');
    }
  });

  test('/health and the OpenAPI document say which environment it is', async () => {
    as('sandbox');
    expect((await call(sandboxApp, 'GET', '/health')).body.environment).toBe('sandbox');
    const doc = (await call(sandboxApp, 'GET', '/v1/openapi.json')).body;
    expect(doc.paths['/v1/sandbox/orders']).toBeDefined();
    as('live');
    const live = (await call(liveApp, 'GET', '/v1/openapi.json')).body;
    expect(live.paths['/v1/sandbox/orders']).toBeUndefined();
    expect(live.servers.map((s: Body) => s.url)).toContain('https://sandbox-api.get-kestrel.com');
  });
});

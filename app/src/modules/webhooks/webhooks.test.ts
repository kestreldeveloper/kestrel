import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { verifyWebhook } from '../../../../sdk/src/webhooks';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { cards, type OrderStatus, orders, webhookDeliveries, webhookEndpoints } from '../../db/schema';
import { alertSettings } from '../../lib/alerts';
import { closeRedis, getRedis } from '../../lib/redis';
import { softAuthenticator } from '../accounts/testkit';
import { openApiDocument } from '../api/openapi';
import { authSettings } from '../auth/service';
import { signOwnerAction, withStepUp } from '../auth/stepup.testkit';
import { transition, updateCardStatus } from '../orders/repository';
import { decryptSecret, encryptSecret, signatureHeader, webhookKeySettings } from './crypto';
import { type EmitJob, emitBatchCompleted, JOB_DRAIN, JOB_EMIT, WEBHOOK_EVENTS, webhookDeps } from './events';
import { DISABLE_AFTER, deliveryDeps, drainEndpoint, MAX_ATTEMPTS, processEmit, sweepWebhooks } from './jobs';
import { checkUrlShape, isPublicAddress, type ResolvedAddress, ssrfDeps } from './ssrf';
import { type DeliveryRequest, httpsTransport } from './transport';

const KEY = 'ab'.repeat(32);
const ORIGIN = 'http://localhost:3000';
const app = createApp();
// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely in tests
type Body = Record<string, any>;
async function call(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Body };
}
/** POST; an owner action (r3-auth-01: webhook changes too) carries the owner's step-up, as the console sends it. */
const post = async (path: string, body: unknown = {}, token?: string) => {
  const auth = token ? owners.get(token) : undefined;
  return call(
    'POST',
    path,
    await signOwnerAction(app, path, body, token, auth ? { auth } : undefined),
    token,
  );
};
const get = (path: string, token?: string) => call('GET', path, undefined, token);

/** The owner passkey behind each owner session (owner actions carry a step-up, r2-ops-01). */
const owners = new Map<string, ReturnType<typeof softAuthenticator>>();
const ownerBody = async (
  orgId: string,
  token: string,
  purpose: 'add-member' | 'create-api-key',
  body: Body,
) =>
  withStepUp(app, {
    token,
    signer: { auth: owners.get(token) ?? softAuthenticator() },
    purpose,
    orgId,
    body,
  });

async function newOrg(name = 'Acme') {
  const auth = softAuthenticator();
  const opts = await post('/v1/auth/passkey/register-options', { label: 'owner' });
  const res = await post('/v1/orgs', {
    name,
    credential: { kind: 'passkey', registration: auth.register(opts.body.challenge) },
    bearer: true,
  });
  expect(res.status).toBe(201);
  owners.set(res.body.session.token, auth);
  return { orgId: res.body.org.orgId as string, token: res.body.session.token as string };
}

async function member(orgId: string, ownerToken: string, role: string) {
  const inv = await post(
    `/v1/orgs/${orgId}/members`,
    await ownerBody(orgId, ownerToken, 'add-member', { role, label: role }),
    ownerToken,
  );
  const auth = softAuthenticator();
  const opts = await post('/v1/auth/passkey/register-options', {});
  const acc = await post('/v1/invites/accept', {
    code: inv.body.inviteCode,
    credential: { kind: 'passkey', registration: auth.register(opts.body.challenge) },
    bearer: true,
  });
  expect(acc.status).toBe(200);
  return acc.body.session.token as string;
}

async function apiKey(orgId: string, ownerToken: string, scopes: string[]) {
  const k = await post(
    `/v1/orgs/${orgId}/api-keys`,
    await ownerBody(orgId, ownerToken, 'create-api-key', { name: scopes.join(' '), scopes }),
    ownerToken,
  );
  expect(k.status).toBe(201);
  return k.body.key as string;
}

// ---- fakes: DNS, the queue, the receiver, the alert channel ----
let dns: Record<string, ResolvedAddress[]> = {};
let jobs: { name: string; data: unknown; opts?: { jobId?: string; delay?: number } }[] = [];
let sent: DeliveryRequest[] = [];
let answer: (r: DeliveryRequest) => Promise<{ status: number }> = async () => ({ status: 200 });
let alerts: string[] = [];
let clock = 1_797_811_200_000;
const PUBLIC = [{ address: '93.184.215.14', family: 4 as const }];

const real = {
  lookup: ssrfDeps.lookup,
  enqueue: webhookDeps.enqueue,
  transport: deliveryDeps.transport,
  now: deliveryDeps.now,
  key: webhookKeySettings.key,
  alertUrl: alertSettings.url,
  alertFetch: alertSettings.fetch,
  origins: authSettings.origins,
  rpId: authSettings.rpId,
};

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE webhook_deliveries, webhook_endpoints, approvals, approval_requests, api_keys, auth_sessions,
        batch_rows, batches, org_orders, member_credentials, org_policies, org_members, orgs, audit_log, refunds,
        receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
  );
  const redis = getRedis();
  const keys = [
    ...(await redis.keys('rl:*')),
    ...(await redis.keys('webhooks:*')),
    ...(await redis.keys('alert:*')),
  ];
  if (keys.length) await redis.del(...keys);
  dns = { 'hooks.example.com': PUBLIC };
  jobs = [];
  sent = [];
  alerts = [];
  answer = async () => ({ status: 200 });
  clock = 1_797_811_200_000;
  ssrfDeps.lookup = async (h) => {
    const a = dns[h];
    if (!a) throw new Error('ENOTFOUND');
    return a;
  };
  webhookDeps.enqueue = async (name, data, opts) => {
    jobs.push({ name, data, opts });
  };
  deliveryDeps.transport = async (r) => {
    sent.push(r);
    return answer(r);
  };
  deliveryDeps.now = () => clock;
  webhookKeySettings.key = () => KEY;
  alertSettings.url = 'https://alerts.example.test/x';
  alertSettings.fetch = async (_u, init) => {
    alerts.push(String(init.body));
    return new Response('ok');
  };
  authSettings.origins = () => [ORIGIN];
  authSettings.rpId = () => 'localhost';
});
afterEach(() => {
  ssrfDeps.lookup = real.lookup;
  webhookDeps.enqueue = real.enqueue;
  deliveryDeps.transport = real.transport;
  deliveryDeps.now = real.now;
  webhookKeySettings.key = real.key;
  alertSettings.url = real.alertUrl;
  alertSettings.fetch = real.alertFetch;
  authSettings.origins = real.origins;
  authSettings.rpId = real.rpId;
});
afterAll(closeRedis);
afterAll(closeDb);

let seq = 0;
async function seedOrder(orgId: string | null, status: OrderStatus = 'bridged'): Promise<string> {
  seq++;
  const id = `ord_${seq.toString(16).padStart(32, '0')}`;
  const at = new Date();
  await getDb()
    .insert(orders)
    .values({
      id,
      orgId,
      status,
      payerAddress: '0x1111111111111111111111111111111111111111',
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      providerFeeMicros: 2_250_000n,
      relayFeeMicros: 80_000n,
      kestrelFeeMicros: 750_000n,
      amountIn: 52_330_000n,
      total: 53_080_000n,
      totalMicros: 53_080_000n,
      maxTotalMicros: 55_080_000n,
      originChain: 4663,
      originAsset: 'USDG',
      relayRequestId: `0x${seq.toString(16).padStart(64, '0')}`,
      providerInvoiceId: `inv_wh_${seq}`,
      invoiceExpiresAt: new Date(at.getTime() + 1800_000),
      lockedUntil: new Date(at.getTime() + 1200_000),
      recipientEmailHash: `0x${'0'.repeat(64)}`,
    });
  return id;
}

async function createHook(orgId: string, token: string, events: string[] = ['order.paid', 'order.review']) {
  const res = await post(
    `/v1/orgs/${orgId}/webhooks`,
    { url: 'https://hooks.example.com/kestrel?x=1', events },
    token,
  );
  expect(res.status).toBe(201);
  return res.body as { webhookId: string; secret: string };
}

/** Runs the queued emit jobs, then the queued drains, like the worker would. */
async function runQueued() {
  const emits = jobs.filter((j) => j.name === JOB_EMIT);
  jobs = jobs.filter((j) => j.name !== JOB_EMIT);
  for (const j of emits) await processEmit(j.data as EmitJob);
  const drains = [
    ...new Set(
      jobs.filter((j) => j.name === JOB_DRAIN).map((j) => (j.data as { endpointId: string }).endpointId),
    ),
  ];
  jobs = [];
  // a run stops at the first failed attempt (the next one is queued after the endpoint backoff): run until idle
  for (const id of drains) for (let i = 0; i < 100 && (await drainEndpoint(id)); i++);
}

const deliveries = (endpointId: string) =>
  getDb()
    .select()
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.endpointId, endpointId))
    .orderBy(webhookDeliveries.id);

describe('destination rules (SSRF)', () => {
  test('addresses: public passes; private, loopback, link-local, CGNAT, multicast, metadata and mapped forms do not', () => {
    for (const ip of [
      '93.184.215.14',
      '8.8.8.8',
      '1.1.1.1',
      '2606:4700:4700::1111',
      '2a00:1450:4001:80b::200e',
    ])
      expect(`${ip} ${isPublicAddress(ip)}`).toBe(`${ip} true`);
    for (const ip of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '100.100.100.200',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '192.0.0.170',
      '198.18.0.1',
      '203.0.113.9',
      '224.0.0.1',
      '239.255.255.250',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::127.0.0.1',
      '64:ff9b::a9fe:a9fe',
      'fc00::1',
      'fd00:ec2::254',
      'fe80::1',
      'fe80::1%en0',
      'fec0::1',
      'ff02::1',
      '2001:db8::1',
      '2001::1',
      '2002:7f00:1::1',
      'not-an-ip',
    ])
      expect(`${ip} ${isPublicAddress(ip)}`).toBe(`${ip} false`);
    expect(isPublicAddress('::ffff:93.184.215.14')).toBe(true);
  });

  test('URL shape: https, port 443, no credentials, no private names or literals', () => {
    expect(checkUrlShape('https://hooks.example.com/a?b=1').hostname).toBe('hooks.example.com');
    expect(checkUrlShape('https://hooks.example.com:443/a').port).toBe('');
    const refused = (u: string) => {
      try {
        checkUrlShape(u);
        return 'accepted';
      } catch (e) {
        return (e as { why?: string }).why;
      }
    };
    expect(refused('http://hooks.example.com/')).toBe('not_https');
    expect(refused('https://user:pw@hooks.example.com/')).toBe('credentials_in_url');
    expect(refused('https://hooks.example.com:8443/')).toBe('port_not_443');
    expect(refused('https://localhost/')).toBe('private_name');
    expect(refused('https://api.internal/')).toBe('private_name');
    expect(refused('https://intranet/')).toBe('private_name');
    expect(refused('https://127.0.0.1/')).toBe('private_address');
    expect(refused('https://2130706433/')).toBe('private_address');
    expect(refused('https://0x7f.1/')).toBe('private_address');
    expect(refused('https://[::1]/')).toBe('private_address');
    expect(refused('https://[::ffff:169.254.169.254]/')).toBe('private_address');
    expect(refused('ftp://hooks.example.com/')).toBe('not_https');
    expect(refused('nonsense')).toBe('invalid_url');
  });

  test('the production transport refuses http and private addresses before any I/O', async () => {
    const req = (url: string, address: string) => ({
      url,
      address: { address, family: 4 as const },
      headers: {},
      body: '{}',
    });
    await expect(httpsTransport(req('http://hooks.example.com/', '93.184.215.14'))).rejects.toThrow(
      'not_https',
    );
    await expect(httpsTransport(req('https://hooks.example.com/', '127.0.0.1'))).rejects.toThrow(
      'private_address',
    );
    await expect(httpsTransport(req('https://hooks.example.com/', '169.254.169.254'))).rejects.toThrow(
      'private_address',
    );
    await expect(httpsTransport(req('https://hooks.example.com:8443/', '93.184.215.14'))).rejects.toThrow(
      'port_not_443',
    );
  });
});

describe('endpoint management', () => {
  test('an owner creates a webhook; the secret is shown once and stored encrypted', async () => {
    const { orgId, token } = await newOrg();
    const hook = await createHook(orgId, token);
    expect(hook.webhookId).toMatch(/^whk_[0-9a-f]{32}$/);
    expect(hook.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const [row] = await getDb()
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, hook.webhookId));
    expect(row?.secretEnc).not.toContain(hook.secret);
    expect(JSON.stringify(row)).not.toContain(hook.secret.slice(6));
    expect(decryptSecret(row?.secretEnc as string, hook.webhookId)).toBe(hook.secret);
    // bound to the endpoint: the ciphertext does not open under another id
    expect(() => decryptSecret(row?.secretEnc as string, 'whk_other')).toThrow();
    const list = await get(`/v1/orgs/${orgId}/webhooks`, token);
    expect(list.status).toBe(200);
    expect(list.body.webhooks).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain('whsec_');
    expect(list.body.webhooks[0].events).toEqual(['order.paid', 'order.review']);
  });

  test('bad URLs and events are refused; DNS answers are checked (one private answer refuses)', async () => {
    const { orgId, token } = await newOrg();
    const url = (u: string, events = ['order.paid']) =>
      post(`/v1/orgs/${orgId}/webhooks`, { url: u, events }, token);
    expect((await url('http://hooks.example.com/')).body.error.details.rule).toBe('not_https');
    expect((await url('https://hooks.example.com:444/')).body.error.details.rule).toBe('port_not_443');
    expect((await url('https://a:b@hooks.example.com/')).body.error.details.rule).toBe('credentials_in_url');
    dns['rebind.example.com'] = [PUBLIC[0] as ResolvedAddress, { address: '10.0.0.5', family: 4 }];
    expect((await url('https://rebind.example.com/')).body.error.details.rule).toBe('private_address');
    dns['meta.example.com'] = [{ address: 'fd00:ec2::254', family: 6 }];
    expect((await url('https://meta.example.com/')).body.error.details.rule).toBe('private_address');
    expect((await url('https://nxdomain.example.com/')).body.error.details.rule).toBe('dns_failed');
    expect((await url('https://hooks.example.com/', ['card.stolen'])).status).toBe(400);
    expect((await url('https://hooks.example.com/', [])).status).toBe(400);
    expect((await get(`/v1/orgs/${orgId}/webhooks`, token)).body.webhooks).toHaveLength(0);
  });

  test('without WEBHOOK_SECRET_KEY nothing can be created', async () => {
    const { orgId, token } = await newOrg();
    webhookKeySettings.key = () => '';
    const res = await post(
      `/v1/orgs/${orgId}/webhooks`,
      { url: 'https://hooks.example.com/', events: ['order.paid'] },
      token,
    );
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('not set up');
  });

  test('roles and scopes: owner or a webhooks:write key only, and only for its own org', async () => {
    const { orgId, token } = await newOrg();
    const viewer = await member(orgId, token, 'viewer');
    const buyer = await member(orgId, token, 'buyer');
    const body = { url: 'https://hooks.example.com/', events: ['order.paid'] };
    expect((await post(`/v1/orgs/${orgId}/webhooks`, body, viewer)).status).toBe(403);
    expect((await post(`/v1/orgs/${orgId}/webhooks`, body, buyer)).status).toBe(403);
    expect((await get(`/v1/orgs/${orgId}/webhooks`, buyer)).status).toBe(403);
    expect((await post(`/v1/orgs/${orgId}/webhooks`, body)).status).toBe(401);
    const ledgerKey = await apiKey(orgId, token, ['ledger:read']);
    const res = await post(`/v1/orgs/${orgId}/webhooks`, body, ledgerKey);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain('webhooks:write');
    const hookKey = await apiKey(orgId, token, ['webhooks:write']);
    const made = await post(`/v1/orgs/${orgId}/webhooks`, body, hookKey);
    expect(made.status).toBe(201);
    expect((await get(`/v1/orgs/${orgId}/webhooks`, hookKey)).body.webhooks).toHaveLength(1);
    const other = await newOrg('Other');
    expect((await post(`/v1/orgs/${other.orgId}/webhooks`, body, hookKey)).status).toBe(403);
    expect((await get(`/v1/orgs/${other.orgId}/webhooks`, token)).status).toBe(403);
    expect(
      (await post(`/v1/orgs/${other.orgId}/webhooks/${made.body.webhookId}/disable`, {}, other.token)).status,
    ).toBe(404);
  });

  test('rotate gives a new secret once; disable stops the endpoint and its waiting deliveries', async () => {
    const { orgId, token } = await newOrg();
    const hook = await createHook(orgId, token);
    const rot = await post(`/v1/orgs/${orgId}/webhooks/${hook.webhookId}/rotate`, {}, token);
    expect(rot.status).toBe(200);
    expect(rot.body.secret).toMatch(/^whsec_/);
    expect(rot.body.secret).not.toBe(hook.secret);
    const [row] = await getDb()
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, hook.webhookId));
    expect(decryptSecret(row?.secretEnc as string, hook.webhookId)).toBe(rot.body.secret);
    // a waiting delivery is failed when the endpoint is disabled
    const orderId = await seedOrder(orgId);
    await transition(orderId, 'bridged', 'paid', { actor: 'worker' });
    const emits = jobs.filter((j) => j.name === JOB_EMIT);
    for (const j of emits) await processEmit(j.data as EmitJob);
    const off = await post(`/v1/orgs/${orgId}/webhooks/${hook.webhookId}/disable`, {}, token);
    expect(off.status).toBe(200);
    expect(off.body.active).toBe(false);
    expect(off.body.disabledReason).toBe('owner');
    expect((await deliveries(hook.webhookId)).map((d) => [d.status, d.lastError])).toEqual([
      ['failed', 'endpoint_disabled'],
    ]);
    expect((await post(`/v1/orgs/${orgId}/webhooks/${hook.webhookId}/disable`, {}, token)).status).toBe(200);
    expect((await post(`/v1/orgs/${orgId}/webhooks/${hook.webhookId}/rotate`, {}, token)).status).toBe(409);
    expect((await post(`/v1/orgs/${orgId}/webhooks/whk_nope/rotate`, {}, token)).status).toBe(404);
    // nothing new is queued for a disabled endpoint
    jobs = [];
    const second = await seedOrder(orgId);
    await transition(second, 'bridged', 'paid', { actor: 'worker' });
    expect(jobs).toHaveLength(0);
  });
});

describe('events and delivery', () => {
  test('order.paid is delivered once, signed, verifiable with the SDK, with no buyer data', async () => {
    const { orgId, token } = await newOrg();
    const hook = await createHook(orgId, token);
    const orderId = await seedOrder(orgId);
    await transition(orderId, 'bridged', 'paid', { actor: 'worker' });
    expect(jobs.map((j) => j.name)).toEqual([JOB_EMIT]);
    // replaying the emit does not deliver twice
    const emit = jobs[0]?.data as EmitJob;
    await runQueued();
    expect(await processEmit(emit)).toBe(0);
    await runQueued();
    expect(sent).toHaveLength(1);
    const r = sent[0] as DeliveryRequest;
    expect(r.url).toBe('https://hooks.example.com/kestrel?x=1');
    expect(r.address).toEqual(PUBLIC[0] as ResolvedAddress);
    expect(r.headers['content-type']).toBe('application/json');
    expect(r.headers['kestrel-event-id']).toBe(emit.eventId);
    const event = JSON.parse(r.body);
    expect(event).toEqual({
      id: emit.eventId,
      type: 'order.paid',
      created: expect.any(Number),
      data: { orderId, status: 'paid' },
    });
    expect(event.id).toMatch(/^evt_[0-9a-f]{32}$/);
    const sig = r.headers['kestrel-signature'] as string;
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    const t = Number(sig.slice(2, sig.indexOf(',')));
    expect(t).toBe(Math.floor(clock / 1000));
    expect(await verifyWebhook(hook.secret, sig, r.body, 300, t)).toBe(true);
    expect(await verifyWebhook(hook.secret, sig, r.body, 300, t + 301)).toBe(false);
    expect(r.body).not.toMatch(/@|recipient|email|name/i);
    const [d] = await deliveries(hook.webhookId);
    expect([d?.status, d?.attempts, d?.lastCode]).toEqual(['delivered', 1, 200]);
  });

  test('the server signer matches the shared SDK vector', () => {
    const doc = JSON.parse(
      readFileSync(new URL('../../../../sdk-python/tests/webhook_vectors.json', import.meta.url), 'utf8'),
    ) as { secret: string; t: number; body: string; header: string };
    expect(signatureHeader(doc.secret, doc.t, doc.body)).toBe(doc.header);
    const enc = encryptSecret(doc.secret, 'whk_a');
    expect(decryptSecret(enc, 'whk_a')).toBe(doc.secret);
  });

  test('order.review carries the support id; orders without an org and unsubscribed events queue nothing', async () => {
    const { orgId, token } = await newOrg();
    const hook = await createHook(orgId, token, ['order.review']);
    const noOrg = await seedOrder(null);
    await transition(noOrg, 'bridged', 'paid', { actor: 'worker' });
    await transition(noOrg, 'paid', 'review', { actor: 'worker', reason: 'x' });
    const paidOnly = await seedOrder(orgId);
    await transition(paidOnly, 'bridged', 'paid', { actor: 'worker' });
    expect(jobs).toHaveLength(0);
    await transition(paidOnly, 'paid', 'review', { actor: 'worker', reason: 'provider_issue_failed' });
    await runQueued();
    expect(sent).toHaveLength(1);
    const event = JSON.parse((sent[0] as DeliveryRequest).body);
    expect(event.type).toBe('order.review');
    expect(event.data).toEqual({
      orderId: paidOnly,
      status: 'review',
      supportId: `sup_${paidOnly.slice(4, 16)}`,
    });
    expect((await deliveries(hook.webhookId))[0]?.status).toBe('delivered');
  });

  test('card.delivered and card.activated come from card status changes, once each, with last 4 only', async () => {
    const { orgId, token } = await newOrg();
    await createHook(orgId, token, ['card.delivered', 'card.activated', 'card.failed']);
    const orderId = await seedOrder(orgId, 'fulfilled');
    await getDb().insert(cards).values({
      orderId,
      providerCardId: 'card_wh_1',
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
    });
    await updateCardStatus('card_wh_1', 'delivered', '4242');
    await updateCardStatus('card_wh_1', 'delivered', '4242'); // no change, no event
    await runQueued();
    await updateCardStatus('card_wh_1', 'activated', '4242');
    await runQueued();
    expect(sent.map((r) => JSON.parse(r.body).type)).toEqual(['card.delivered', 'card.activated']);
    expect(JSON.parse((sent[0] as DeliveryRequest).body).data).toEqual({
      orderId,
      status: 'delivered',
      cardId: '1',
      last4: '4242',
    });
    expect(sent.every((r) => !r.body.includes('card_wh_1'))).toBe(true);
  });

  test('an emit for a change that is not committed is retried, not delivered', async () => {
    const { orgId, token } = await newOrg();
    await createHook(orgId, token);
    const orderId = await seedOrder(orgId);
    const fake: EmitJob = { type: 'order.paid', eventId: 'evt_x', at: Date.now(), orderId, version: 1 };
    await expect(processEmit(fake)).rejects.toThrow('not visible');
  });

  test('batch.completed is emitted by the exported function', async () => {
    const { orgId, token } = await newOrg();
    const hook = await createHook(orgId, token, ['batch.completed']);
    expect(
      await emitBatchCompleted({ orgId, batchId: 'bat_1', status: 'completed', rows: 3, ok: 2, failed: 1 }),
    ).toBe(true);
    await runQueued();
    expect(JSON.parse((sent[0] as DeliveryRequest).body).data).toEqual({
      batchId: 'bat_1',
      status: 'completed',
      rows: 3,
      ok: 2,
      failed: 1,
    });
    expect((await deliveries(hook.webhookId))[0]?.status).toBe('delivered');
  });

  test('one sender per endpoint, oldest event first', async () => {
    const { orgId, token } = await newOrg();
    const hook = await createHook(orgId, token);
    const ids = [await seedOrder(orgId), await seedOrder(orgId), await seedOrder(orgId)];
    for (const id of ids) {
      await transition(id, 'bridged', 'paid', { actor: 'worker' });
      await Bun.sleep(3);
    }
    // emits processed in reverse; delivery order still follows the event time
    const emits = jobs.filter((j) => j.name === JOB_EMIT).reverse();
    jobs = [];
    for (const j of emits) await processEmit(j.data as EmitJob);
    // another run holds the endpoint: this one backs off and queues a later drain
    await getRedis().set(`webhooks:lock:${hook.webhookId}`, 'other', 'PX', 5000);
    jobs = [];
    expect(await drainEndpoint(hook.webhookId)).toBeNull();
    expect(sent).toHaveLength(0);
    expect(jobs[0]?.opts?.delay).toBe(3000);
    await getRedis().del(`webhooks:lock:${hook.webhookId}`);
    let inFlight = 0;
    let most = 0;
    answer = async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await Bun.sleep(5);
      inFlight--;
      return { status: 204 };
    };
    const runs = await Promise.all([drainEndpoint(hook.webhookId), drainEndpoint(hook.webhookId)]);
    expect(runs.filter((r) => r === null)).toHaveLength(1);
    expect(most).toBe(1);
    expect(sent.map((r) => JSON.parse(r.body).data.orderId)).toEqual(ids);
  });

  test('retries back off over about a day, then the delivery fails; no redirect is followed', async () => {
    const { orgId, token } = await newOrg();
    const hook = await createHook(orgId, token);
    const orderId = await seedOrder(orgId);
    await transition(orderId, 'bridged', 'paid', { actor: 'worker' });
    answer = async () => ({ status: 302 });
    await runQueued();
    const start = clock;
    let [d] = await deliveries(hook.webhookId);
    expect([d?.status, d?.attempts, d?.lastCode, d?.lastError]).toEqual(['pending', 1, 302, 'http_302']);
    expect(d?.nextAttemptAt.getTime()).toBe(start + 60_000);
    // the drain scheduled itself for the retry time
    expect(jobs.find((j) => j.name === JOB_DRAIN)?.opts?.delay).toBe(60_000);
    // not due yet: nothing is sent
    await drainEndpoint(hook.webhookId);
    expect(sent).toHaveLength(1);
    answer = async () => {
      throw new Error('timeout');
    };
    for (let i = 2; i <= MAX_ATTEMPTS; i++) {
      [d] = await deliveries(hook.webhookId);
      clock = (d?.nextAttemptAt.getTime() as number) + 1;
      await drainEndpoint(hook.webhookId);
    }
    [d] = await deliveries(hook.webhookId);
    expect([d?.status, d?.attempts, d?.lastError]).toEqual(['failed', MAX_ATTEMPTS, 'timeout']);
    const hours = (clock - start) / 3600_000;
    expect(hours).toBeGreaterThan(20);
    expect(hours).toBeLessThan(26);
    expect(sent).toHaveLength(MAX_ATTEMPTS);
    clock += 86_400_000;
    await drainEndpoint(hook.webhookId);
    expect(sent).toHaveLength(MAX_ATTEMPTS);
  });

  test('a host that now resolves to a private address is not contacted (checked again at delivery)', async () => {
    const { orgId, token } = await newOrg();
    const hook = await createHook(orgId, token);
    const orderId = await seedOrder(orgId);
    await transition(orderId, 'bridged', 'paid', { actor: 'worker' });
    dns['hooks.example.com'] = [{ address: '169.254.169.254', family: 4 }];
    await runQueued();
    expect(sent).toHaveLength(0);
    const [d] = await deliveries(hook.webhookId);
    expect([d?.status, d?.attempts, d?.lastError]).toEqual(['pending', 1, 'private_address']);
  });

  test(`after ${DISABLE_AFTER} failed attempts in a row the endpoint is disabled and an alert goes out`, async () => {
    const { orgId, token } = await newOrg();
    const hook = await createHook(orgId, token);
    answer = async () => ({ status: 500 });
    for (let i = 0; i < 25; i++) {
      const id = await seedOrder(orgId);
      await transition(id, 'bridged', 'paid', { actor: 'worker' });
    }
    await runQueued();
    expect(sent).toHaveLength(DISABLE_AFTER);
    const [ep] = await getDb().select().from(webhookEndpoints).where(eq(webhookEndpoints.id, hook.webhookId));
    expect([ep?.active, ep?.disabledReason, ep?.consecutiveFailures]).toEqual([
      false,
      'failing',
      DISABLE_AFTER,
    ]);
    const ds = await deliveries(hook.webhookId);
    expect(ds.filter((d) => d.status === 'pending')).toHaveLength(0);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain(hook.webhookId);
    expect(alerts[0]).not.toContain('kestrel?x=1');
    // a success in between resets the count
    const again = await createHook(orgId, token);
    let n = 0;
    answer = async () => ({ status: ++n === 10 ? 200 : 500 });
    for (let i = 0; i < 15; i++) {
      const id = await seedOrder(orgId);
      await transition(id, 'bridged', 'paid', { actor: 'worker' });
    }
    await runQueued();
    const [ep2] = await getDb()
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, again.webhookId));
    expect([ep2?.active, ep2?.consecutiveFailures]).toEqual([true, 5]);
  });

  test('the sweep queues a drain for endpoints with due deliveries', async () => {
    const { orgId, token } = await newOrg();
    const hook = await createHook(orgId, token);
    const orderId = await seedOrder(orgId);
    await transition(orderId, 'bridged', 'paid', { actor: 'worker' });
    for (const j of jobs.filter((x) => x.name === JOB_EMIT)) await processEmit(j.data as EmitJob);
    jobs = [];
    expect(await sweepWebhooks()).toBe(1);
    expect(jobs.map((j) => (j.data as { endpointId: string }).endpointId)).toEqual([hook.webhookId]);
  });
});

test('the OpenAPI document lists the webhook routes and every event', () => {
  const doc = openApiDocument();
  expect(Object.keys(doc.webhooks).sort()).toEqual([...WEBHOOK_EVENTS].sort());
  for (const p of [
    '/v1/orgs/{id}/webhooks',
    '/v1/orgs/{id}/webhooks/{hookId}/disable',
    '/v1/orgs/{id}/webhooks/{hookId}/rotate',
  ])
    expect(Object.keys(doc.paths)).toContain(p);
});

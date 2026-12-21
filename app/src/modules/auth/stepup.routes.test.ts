// r3-auth-01 regression: every state-changing route of the account, org and webhook surface is classified here. The
// list is read from the mounted app: a new POST, PUT, PATCH or DELETE route under /v1/orgs, /v1/auth or /v1/invites,
// or any webhook route, that is not in ROUTES fails this test, so it cannot ship without deciding whether a session
// alone may do it. Every route with a step-up purpose must answer 403 REAUTH_REQUIRED to a valid owner session that
// sends no proof (SECURITY.md "Accounts, sessions and privileged actions (API)").
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { closeRedis, getRedis } from '../../lib/redis';
import { softAuthenticator } from '../accounts/testkit';
import { webhookKeySettings } from '../webhooks/crypto';
import { auditDeps } from './audit';
import { authSettings, type StepUpPurpose } from './service';
import * as kit from './stepup.testkit';

// read through the namespace so this file also loads (and fails on the routes) on a tree whose kit predates the table
const OWNER_ACTIONS = (kit as Partial<typeof kit>).OWNER_ACTIONS ?? [];
const { withStepUp } = kit;

type Fixture = {
  orgId: string;
  memberId: string;
  credentialId: string;
  keyId: string;
  hookId: string;
  registration: unknown;
};
type Entry =
  | { stepUp: StepUpPurpose; body?: (f: Fixture) => Record<string, unknown> }
  | { sessionOnly: string }
  | { noSession: string };

/** method + route -> how it is protected. Session-only and no-session routes say why. */
const ROUTES: Record<string, Entry> = {
  // ---- /v1/auth
  'POST /v1/auth/passkey/register-options': { noSession: 'issues a registration challenge; adds nothing' },
  'POST /v1/auth/step-up/options': { sessionOnly: 'issues the step-up challenge itself; changes nothing' },
  'POST /v1/auth/passkey/add': { stepUp: 'add-passkey', body: (f) => ({ registration: f.registration }) },
  'POST /v1/auth/sessions/revoke-all': {
    sessionOnly: "the member's own sign-out everywhere: it only ends access, and lists what it leaves",
  },
  'POST /v1/auth/passkey/login-options': { noSession: 'sign-in: issues a challenge' },
  'POST /v1/auth/passkey/login': { noSession: 'sign-in: proves the passkey itself' },
  'POST /v1/auth/wallet/nonce': { noSession: 'sign-in: issues a nonce (step-up purposes refused)' },
  'POST /v1/auth/wallet/login': { noSession: 'sign-in: proves the wallet itself' },
  'POST /v1/auth/logout': { sessionOnly: "ends the request's own session" },
  // ---- organizations and members
  'POST /v1/orgs': { noSession: 'creates a new org with a fresh, purpose-bound credential proof' },
  'POST /v1/invites/accept': { noSession: 'redeems a single-use invite with a fresh credential proof' },
  'POST /v1/orgs/:id/members': { stepUp: 'add-member', body: () => ({ role: 'viewer', label: 'x' }) },
  'POST /v1/orgs/:id/members/:memberId/role': { stepUp: 'set-role', body: () => ({ role: 'buyer' }) },
  'POST /v1/orgs/:id/members/:memberId/remove': { stepUp: 'remove-member' },
  'DELETE /v1/orgs/:id/members/:memberId/credentials/:credentialId': { stepUp: 'remove-credential' },
  'POST /v1/orgs/:id/members/:memberId/credentials/:credentialId/remove': { stepUp: 'remove-credential' },
  'POST /v1/orgs/:id/policy': { stepUp: 'set-policy', body: () => ({ maxPerCardUsd: '100' }) },
  'POST /v1/orgs/:id/api-keys': {
    stepUp: 'create-api-key',
    body: () => ({ name: 'erp', scopes: ['orders:read'] }),
  },
  'POST /v1/orgs/:id/api-keys/:keyId/revoke': { stepUp: 'revoke-api-key' },
  // ---- buying within the owner-set policy (no change to who can act or what the org exposes)
  'POST /v1/orgs/:id/checkout/quote': {
    sessionOnly: 'buyer action within the policy (or an orders:write key)',
  },
  'POST /v1/orgs/:id/approvals': { sessionOnly: 'buyer order proposal within the policy' },
  'POST /v1/orgs/:id/approvals/:requestId/options': {
    sessionOnly: 'issues the approval challenge; changes nothing',
  },
  'POST /v1/orgs/:id/approvals/:requestId/approve': {
    sessionOnly: "carries the approver's own passkey assertion or wallet signature over the order",
  },
  'POST /v1/orgs/:id/batches': {
    sessionOnly: 'buyer batch upload within the policy (or a batches:write key)',
  },
  'POST /v1/orgs/:id/batches/:batchId/approval': {
    sessionOnly: 'asks for approvals; approvers sign themselves',
  },
  'POST /v1/orgs/:id/batches/:batchId/pay': { sessionOnly: 'builds the payment; the buyer pays on chain' },
  'POST /v1/orgs/:id/batches/:batchId/submitted': {
    sessionOnly: 'a hint; the worker finds the payment itself',
  },
  // ---- webhooks (an API key with webhooks:write needs no step-up: the scope is the owner's earlier, audited choice)
  'POST /v1/orgs/:id/webhooks': {
    stepUp: 'manage-webhook',
    body: () => ({ url: 'https://hooks.example.com/x', events: ['order.paid'] }),
  },
  'POST /v1/orgs/:id/webhooks/:hookId/disable': { stepUp: 'manage-webhook' },
  'POST /v1/orgs/:id/webhooks/:hookId/rotate': { stepUp: 'manage-webhook' },
  'POST /v1/webhooks/provider': { noSession: 'inbound provider callback, checked by the provider signature' },
};

const app = createApp();
const inScope = (path: string) =>
  path.startsWith('/v1/orgs') ||
  path.startsWith('/v1/auth/') ||
  path.startsWith('/v1/invites/') ||
  path.includes('/webhooks');
const mounted = () =>
  [
    ...new Set(
      app.routes
        .filter((r) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method) && !r.path.endsWith('*'))
        .map((r) => `${r.method} ${r.path}`),
    ),
  ].filter((k) => inScope(k.slice(k.indexOf(' ') + 1)));

const ORIGIN = 'http://localhost:3000';
const real = {
  rpId: authSettings.rpId,
  origins: authSettings.origins,
  notify: auditDeps.notify,
  key: webhookKeySettings.key,
};
beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  authSettings.rpId = () => 'localhost';
  authSettings.origins = () => [ORIGIN];
  auditDeps.notify = async () => true;
  webhookKeySettings.key = () => 'ab'.repeat(32);
  await getDb().execute(
    sql`TRUNCATE auth_audit, webhook_deliveries, webhook_endpoints, approvals, approval_requests, api_keys,
        auth_sessions, member_credentials, org_policies, org_members, orgs CASCADE`,
  );
  const keys = await getRedis().keys('rl:*');
  if (keys.length) await getRedis().del(...keys);
});
afterEach(() => {
  authSettings.rpId = real.rpId;
  authSettings.origins = real.origins;
  auditDeps.notify = real.notify;
  webhookKeySettings.key = real.key;
});
afterAll(closeRedis);
afterAll(closeDb);

test('every state-changing account, org and webhook route is classified (a new one fails here)', () => {
  const routes = mounted();
  const unlisted = routes.filter((k) => !(k in ROUTES));
  const stale = Object.keys(ROUTES).filter((k) => !routes.includes(k));
  const stepUps = Object.values(ROUTES).filter((e) => 'stepUp' in e).length;
  console.log(`[r3-auth-01] ${routes.length} state-changing routes in scope; ${stepUps} need a step-up`);
  expect(unlisted).toEqual([]);
  expect(stale).toEqual([]);
  // the test kit signs exactly the org routes that need a step-up (so suites that use it stay honest)
  for (const [k, e] of Object.entries(ROUTES)) {
    const path = k.slice(k.indexOf(' ') + 1);
    if (!path.startsWith('/v1/orgs/') || !k.startsWith('POST ') || path.includes('/credentials/')) continue;
    const concrete = path.replace(/:([A-Za-z]+)/g, (_m, n) => `${n}_x`);
    const kit = OWNER_ACTIONS.find((x) => x.re.test(concrete));
    expect([k, kit?.purpose ?? null]).toEqual([k, 'stepUp' in e ? e.stepUp : null]);
  }
});

test('every step-up route answers 403 REAUTH_REQUIRED to a valid owner session with no proof', async () => {
  const owner = softAuthenticator();
  const post = async (path: string, body: unknown, token?: string, method = 'POST') => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-forwarded-for': '198.51.100.8',
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const r = await app.request(path, { method, headers, body: JSON.stringify(body) });
    // biome-ignore lint/suspicious/noExplicitAny: loose body
    return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
  };
  const o = await post('/v1/auth/passkey/register-options', { label: 'owner' });
  const org = await post('/v1/orgs', {
    name: 'Acme',
    credential: { kind: 'passkey', registration: owner.register(o.body.challenge) },
    bearer: true,
  });
  expect(org.status).toBe(201);
  const token = org.body.session.token as string;
  const orgId = org.body.org.orgId as string;
  const signed = (purpose: StepUpPurpose, body: Record<string, unknown>) =>
    withStepUp(app, { token, signer: { auth: owner }, purpose, orgId, body });
  // a second member with a passkey, an API key and a webhook to aim at
  const inv = await post(`/v1/orgs/${orgId}/members`, await signed('add-member', { role: 'viewer' }), token);
  const viewer = softAuthenticator();
  const ro = await post('/v1/auth/passkey/register-options', {});
  const acc = await post('/v1/invites/accept', {
    code: inv.body.inviteCode,
    credential: { kind: 'passkey', registration: viewer.register(ro.body.challenge) },
  });
  expect(acc.status).toBe(200);
  const key = await post(
    `/v1/orgs/${orgId}/api-keys`,
    await signed('create-api-key', { name: 'k', scopes: ['orders:read'] }),
    token,
  );
  expect(key.status).toBe(201);
  const hookId = `whk_${'b'.repeat(32)}`;
  await getDb().execute(
    sql`INSERT INTO webhook_endpoints (id, org_id, url, secret_hash, secret_enc, events)
        VALUES (${hookId}, ${orgId}, 'https://hooks.example.com/x', 'h', 'e', '["order.paid"]'::jsonb)`,
  );
  const rk = await post('/v1/auth/passkey/register-options', {}, token);
  const f: Fixture = {
    orgId,
    memberId: acc.body.memberId,
    credentialId: viewer.credentialId,
    keyId: key.body.keyId,
    hookId,
    registration: softAuthenticator().register(rk.body.challenge),
  };
  const fill = (path: string) =>
    path
      .replace(':id', f.orgId)
      .replace(':memberId', f.memberId)
      .replace(':credentialId', f.credentialId)
      .replace(':keyId', f.keyId)
      .replace(':hookId', f.hookId);
  const results: string[] = [];
  for (const [k, e] of Object.entries(ROUTES)) {
    if (!('stepUp' in e)) continue;
    const [method, path] = k.split(' ') as [string, string];
    const keys = await getRedis().keys('rl:*');
    if (keys.length) await getRedis().del(...keys);
    const r = await post(fill(path), e.body ? e.body(f) : {}, token, method);
    results.push(`${k} -> ${r.status} ${r.body.error?.code ?? ''}`);
    expect([k, r.status, r.body.error?.code]).toEqual([k, 403, 'REAUTH_REQUIRED']);
  }
  console.log(`[r3-auth-01] no proof:\n  ${results.join('\n  ')}`);
  // nothing happened: the member, the key and the webhook are all still there
  const left = (await getDb().execute(
    sql`SELECT (SELECT count(*)::int FROM org_members WHERE id = ${f.memberId} AND removed_at IS NULL) AS m,
               (SELECT count(*)::int FROM api_keys WHERE id = ${f.keyId} AND revoked_at IS NULL) AS k,
               (SELECT count(*)::int FROM webhook_endpoints WHERE id = ${hookId} AND active AND secret_hash = 'h') AS w`,
  )) as unknown as { m: number; k: number; w: number }[];
  expect(left[0]).toEqual({ m: 1, k: 1, w: 1 });
});

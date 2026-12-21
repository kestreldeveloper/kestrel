// r3-auth regression (round 3 review PoC owner-actions-session-only.test.ts, flipped to assert the safe behaviour).
//   r3-auth-01: a copied owner session (no passkey, no wallet) can no longer remove members, revoke API keys or
//               create, disable or rotate webhooks: each answers 403 REAUTH_REQUIRED; with a step-up it works and
//               the audit row names the proof. Webhook changes are audited (API key actors too).
//   r3-auth-04: removing a member signs out a credential left on no member, and the same wallet can be added again.
//   r3-auth-08: the audit row is part of the action's transaction: a failed row leaves no change behind.
//   r3-auth-09: removing a credential or signing out everywhere lists the API keys and webhooks it confirmed.
// Only names that exist on the reviewed tree are imported, so this file also runs (and fails) there. No network: DNS
// for webhook URLs is a fake.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { closeRedis, getRedis } from '../../lib/redis';
import { type SoftAuthenticator, softAuthenticator } from '../accounts/testkit';
import { approverCount } from '../orgs/repository';
import { webhookKeySettings } from '../webhooks/crypto';
import { webhookDeps } from '../webhooks/events';
import { ssrfDeps } from '../webhooks/ssrf';
import { auditDeps } from './audit';
import { authSettings, SIWE_STATEMENTS } from './service';
import { type StepUpSigner, withStepUp } from './stepup.testkit';

const app = createApp();
const ORIGIN = 'http://localhost:3000';
const HOOK_URL = 'https://hooks.example.com/kestrel';
const real = {
  rpId: authSettings.rpId,
  origins: authSettings.origins,
  notify: auditDeps.notify,
  lookup: ssrfDeps.lookup,
  enqueue: webhookDeps.enqueue,
  key: webhookKeySettings.key,
};
// biome-ignore lint/suspicious/noExplicitAny: loose bodies
type Body = Record<string, any>;
async function call(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-forwarded-for': '198.51.100.7',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Body };
}
const post = (p: string, b: unknown = {}, t?: string) => call('POST', p, b, t);
const get = (p: string, t?: string) => call('GET', p, undefined, t);
const clearLimits = async () => {
  const keys = await getRedis().keys('rl:*');
  if (keys.length) await getRedis().del(...keys);
};
const auditRows = async (actions: string[]) =>
  (await getDb().execute(
    sql`SELECT action, proof_kind, proof_id, actor_principal, detail FROM auth_audit
        WHERE action IN ${sql.raw(`(${actions.map((a) => `'${a}'`).join(',')})`)} ORDER BY id`,
  )) as unknown as {
    action: string;
    proof_kind: string | null;
    proof_id: string | null;
    actor_principal: string;
    detail: Body;
  }[];

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  authSettings.rpId = () => 'localhost';
  authSettings.origins = () => [ORIGIN];
  auditDeps.notify = async () => true;
  // every name resolves to one public address (a fake: nothing leaves the machine)
  ssrfDeps.lookup = async () => [{ address: '93.184.215.14', family: 4 as const }];
  webhookDeps.enqueue = async () => {};
  webhookKeySettings.key = () => 'ab'.repeat(32);
  await getDb().execute(
    sql`TRUNCATE auth_audit, webhook_deliveries, webhook_endpoints, approvals, approval_requests, api_keys,
        auth_sessions, member_credentials, org_policies, org_members, orgs CASCADE`,
  );
  await clearLimits();
});
afterEach(() => {
  authSettings.rpId = real.rpId;
  authSettings.origins = real.origins;
  auditDeps.notify = real.notify;
  ssrfDeps.lookup = real.lookup;
  webhookDeps.enqueue = real.enqueue;
  webhookKeySettings.key = real.key;
});
afterAll(closeRedis);
afterAll(closeDb);

async function newOrg(auth: SoftAuthenticator = softAuthenticator()) {
  const o = await post('/v1/auth/passkey/register-options', { label: 'owner' });
  const org = await post('/v1/orgs', {
    name: 'Acme',
    credential: { kind: 'passkey', registration: auth.register(o.body.challenge) },
    bearer: true,
  });
  expect(org.status).toBe(201);
  return {
    auth,
    orgId: org.body.org.orgId as string,
    ownerId: org.body.memberId as string,
    token: org.body.session.token as string,
  };
}
type Org = Awaited<ReturnType<typeof newOrg>>;

// biome-ignore lint/suspicious/noExplicitAny: the purposes of the fixed tree are not all in the reviewed tree's type
type AnyPurpose = any;
async function ownerPost(
  o: Org,
  path: string,
  purpose: AnyPurpose,
  body: Body = {},
  target: string | null = null,
  signer: StepUpSigner = { auth: o.auth },
) {
  const signed = await withStepUp(app, { token: o.token, signer, purpose, orgId: o.orgId, target, body });
  return post(path, signed, o.token);
}

async function invite(o: Org, role: string) {
  const inv = await ownerPost(o, `/v1/orgs/${o.orgId}/members`, 'add-member', { role, label: role });
  expect(inv.status).toBe(201);
  const auth = softAuthenticator();
  const opts = await post('/v1/auth/passkey/register-options', {});
  const acc = await post('/v1/invites/accept', {
    code: inv.body.inviteCode,
    credential: { kind: 'passkey', registration: auth.register(opts.body.challenge) },
    bearer: true,
  });
  expect(acc.status).toBe(200);
  await clearLimits();
  return { auth, memberId: acc.body.memberId as string, token: acc.body.session.token as string };
}

async function walletLogin(account: ReturnType<typeof privateKeyToAccount>) {
  const n = await post('/v1/auth/wallet/nonce', { purpose: 'sign-in' });
  const message = createSiweMessage({
    domain: 'localhost:3000',
    address: account.address,
    statement: SIWE_STATEMENTS['sign-in'],
    uri: ORIGIN,
    version: '1',
    chainId: config.CHAIN_ID,
    nonce: n.body.nonce,
    issuedAt: new Date(),
  });
  return post('/v1/auth/wallet/login', {
    message,
    signature: await account.signMessage({ message }),
    bearer: true,
  });
}

async function createHook(o: Org) {
  const body = { url: HOOK_URL, events: ['order.paid'] };
  const r = await ownerPost(o, `/v1/orgs/${o.orgId}/webhooks`, 'manage-webhook', body, 'create');
  expect(r.status).toBe(201);
  return r.body.webhookId as string;
}

describe('r3-auth-01: owner actions need a step-up, not the session alone', () => {
  test('a copied owner session cannot remove an owner or an approver, or revoke an API key (403 REAUTH_REQUIRED)', async () => {
    const o = await newOrg();
    const owner2 = await invite(o, 'owner');
    const approver = await invite(o, 'approver');
    const key = await ownerPost(o, `/v1/orgs/${o.orgId}/api-keys`, 'create-api-key', {
      name: 'erp',
      scopes: ['orders:read'],
    });
    expect(key.status).toBe(201);
    const before = await approverCount(o.orgId);

    // the attacker holds only o.token: no passkey, no wallet
    const rmOwner = await post(`/v1/orgs/${o.orgId}/members/${owner2.memberId}/remove`, {}, o.token);
    const rmApprover = await post(`/v1/orgs/${o.orgId}/members/${approver.memberId}/remove`, {}, o.token);
    const revoke = await post(`/v1/orgs/${o.orgId}/api-keys/${key.body.keyId}/revoke`, {}, o.token);
    const after = await approverCount(o.orgId);
    console.log(
      `[r3-auth-01] session only: remove other owner ${rmOwner.status} ${rmOwner.body.error?.code ?? ''}, ` +
        `remove approver ${rmApprover.status}, revoke API key ${revoke.status}; approvers ${before} -> ${after}`,
    );
    for (const r of [rmOwner, rmApprover, revoke]) {
      expect(r.status).toBe(403);
      expect(r.body.error?.code).toBe('REAUTH_REQUIRED');
    }
    expect(after).toBe(before);
    expect((await get(`/v1/orgs/${o.orgId}`, owner2.token)).status).toBe(200);
    expect((await get(`/v1/orgs/${o.orgId}`, key.body.key)).status).toBe(200);
  });

  test('a copied owner session cannot create, disable or rotate a webhook', async () => {
    const o = await newOrg();
    const create = await post(
      `/v1/orgs/${o.orgId}/webhooks`,
      { url: 'https://attacker.example.com/feed', events: ['order.paid'] },
      o.token,
    );
    // a real hook, made by the code path that does not need the route's step-up (so this also runs on the old tree)
    const hook = `whk_${'a'.repeat(32)}`;
    await getDb().execute(
      sql`INSERT INTO webhook_endpoints (id, org_id, url, secret_hash, secret_enc, events)
          VALUES (${hook}, ${o.orgId}, ${HOOK_URL}, 'h', 'e', '["order.paid"]'::jsonb)`,
    );
    const disable = await post(`/v1/orgs/${o.orgId}/webhooks/${hook}/disable`, {}, o.token);
    const rotate = await post(`/v1/orgs/${o.orgId}/webhooks/${hook}/rotate`, {}, o.token);
    const [row] = (await getDb().execute(
      sql`SELECT active, secret_hash FROM webhook_endpoints WHERE id = ${hook}`,
    )) as unknown as { active: boolean; secret_hash: string }[];
    const n = (await getDb().execute(
      sql`SELECT count(*)::int AS n FROM webhook_endpoints WHERE org_id = ${o.orgId}`,
    )) as unknown as { n: number }[];
    console.log(
      `[r3-auth-01] session only: webhook create ${create.status}, disable ${disable.status}, rotate ${rotate.status}`,
    );
    for (const r of [create, disable, rotate]) {
      expect(r.status).toBe(403);
      expect(r.body.error?.code).toBe('REAUTH_REQUIRED');
    }
    expect(n[0]?.n).toBe(1);
    expect(row?.active).toBe(true);
    expect(row?.secret_hash).toBe('h');
  });

  test('with a step-up each works once; the proof binds the target; every row names its proof', async () => {
    const o = await newOrg();
    const viewer = await invite(o, 'viewer');
    const other = await invite(o, 'viewer');
    // a proof for one member does not remove another
    const forViewer = await withStepUp(app, {
      token: o.token,
      signer: { auth: o.auth },
      purpose: 'remove-member' as AnyPurpose,
      orgId: o.orgId,
      target: viewer.memberId,
      body: {},
    });
    expect(
      (await post(`/v1/orgs/${o.orgId}/members/${other.memberId}/remove`, forViewer, o.token)).status,
    ).toBe(403);
    // and the proof was spent by that refused attempt: it no longer removes its own target either
    expect(
      (await post(`/v1/orgs/${o.orgId}/members/${viewer.memberId}/remove`, forViewer, o.token)).status,
    ).toBe(403);
    const rm = await ownerPost(
      o,
      `/v1/orgs/${o.orgId}/members/${viewer.memberId}/remove`,
      'remove-member',
      {},
      viewer.memberId,
    );
    expect(rm.status).toBe(200);
    const key = await ownerPost(o, `/v1/orgs/${o.orgId}/api-keys`, 'create-api-key', {
      name: 'erp',
      scopes: ['orders:read'],
    });
    const rv = await ownerPost(
      o,
      `/v1/orgs/${o.orgId}/api-keys/${key.body.keyId}/revoke`,
      'revoke-api-key',
      {},
      key.body.keyId,
    );
    expect(rv.status).toBe(200);
    expect((await get(`/v1/orgs/${o.orgId}`, key.body.key)).status).toBe(401);
    const hook = await createHook(o);
    // a disable proof does not rotate (the action is part of the target)
    const forDisable = await withStepUp(app, {
      token: o.token,
      signer: { auth: o.auth },
      purpose: 'manage-webhook' as AnyPurpose,
      orgId: o.orgId,
      target: `disable:${hook}`,
      body: {},
    });
    expect((await post(`/v1/orgs/${o.orgId}/webhooks/${hook}/rotate`, forDisable, o.token)).status).toBe(403);
    const rot = await ownerPost(
      o,
      `/v1/orgs/${o.orgId}/webhooks/${hook}/rotate`,
      'manage-webhook',
      {},
      `rotate:${hook}`,
    );
    expect(rot.status).toBe(200);
    const off = await ownerPost(
      o,
      `/v1/orgs/${o.orgId}/webhooks/${hook}/disable`,
      'manage-webhook',
      {},
      `disable:${hook}`,
    );
    expect(off.status).toBe(200);
    expect(off.body.active).toBe(false);
    const rows = await auditRows([
      'member.remove',
      'api_key.revoke',
      'webhook.create',
      'webhook.rotate',
      'webhook.disable',
    ]);
    console.log(
      `[r3-auth-01] with step-up: audit ${JSON.stringify(rows.map((r) => [r.action, r.proof_kind]))}`,
    );
    expect(rows.map((r) => r.action)).toEqual([
      'member.remove',
      'api_key.revoke',
      'webhook.create',
      'webhook.rotate',
      'webhook.disable',
    ]);
    for (const r of rows) {
      expect(r.proof_kind).toBe('passkey');
      expect(r.proof_id).toBe(o.auth.credentialId);
    }
    expect(rows[2]?.detail.webhookId).toBe(hook);
  });

  test('a webhooks:write API key keeps working without a step-up, and its changes are audited as the key', async () => {
    const o = await newOrg();
    const key = await ownerPost(o, `/v1/orgs/${o.orgId}/api-keys`, 'create-api-key', {
      name: 'ops',
      scopes: ['webhooks:write'],
    });
    const made = await post(
      `/v1/orgs/${o.orgId}/webhooks`,
      { url: HOOK_URL, events: ['order.paid'] },
      key.body.key,
    );
    expect(made.status).toBe(201);
    expect(
      (await post(`/v1/orgs/${o.orgId}/webhooks/${made.body.webhookId}/rotate`, {}, key.body.key)).status,
    ).toBe(200);
    const rows = await auditRows(['webhook.create', 'webhook.rotate']);
    expect(rows.map((r) => [r.action, r.actor_principal, r.proof_kind])).toEqual([
      ['webhook.create', `api_key:${key.body.keyId}`, null],
      ['webhook.rotate', `api_key:${key.body.keyId}`, null],
    ]);
  });
});

describe('r3-auth-04: a removed member is signed out and can be added again', () => {
  test("the removed wallet's session ends (no membership left) and the same wallet can be re-added", async () => {
    const o = await newOrg();
    const account = privateKeyToAccount(generatePrivateKey());
    const add = await ownerPost(o, `/v1/orgs/${o.orgId}/members`, 'add-member', {
      role: 'approver',
      wallet: account.address,
    });
    expect(add.status).toBe(201);
    const login = await walletLogin(account);
    expect(login.status).toBe(200);
    const session = login.body.token as string;
    const rm = await ownerPost(
      o,
      `/v1/orgs/${o.orgId}/members/${add.body.memberId}/remove`,
      'remove-member',
      {},
      add.body.memberId,
    );
    expect(rm.status).toBe(200);
    const afterRemove = await get('/v1/auth/session', session);
    const onOrg = await get(`/v1/orgs/${o.orgId}`, session);
    await clearLimits();
    const again = await ownerPost(o, `/v1/orgs/${o.orgId}/members`, 'add-member', {
      role: 'approver',
      wallet: account.address,
    });
    console.log(
      `[r3-auth-04] after removal: signedIn=${afterRemove.body.signedIn} org access ${onOrg.status}; ` +
        `adding the same wallet back: ${again.status} ${again.body?.error?.message ?? ''}`,
    );
    expect(afterRemove.body.signedIn).toBe(false);
    expect(onOrg.status).toBe(401);
    expect(again.status).toBe(201);
    // and it signs in to that org again
    const back = await walletLogin(account);
    expect(back.body.memberships.map((m: Body) => m.orgId)).toEqual([o.orgId]);
  });

  test('a person removed from one org keeps their session while still a member of another', async () => {
    const a = await newOrg();
    const b = await newOrg();
    const v = await invite(a, 'viewer');
    // the same person (same passkey) joins b too
    const inv = await ownerPost(b, `/v1/orgs/${b.orgId}/members`, 'add-member', {
      role: 'viewer',
      label: 'v',
    });
    const ro = await post('/v1/auth/passkey/register-options', {});
    const acc = await post('/v1/invites/accept', {
      code: inv.body.inviteCode,
      credential: { kind: 'passkey', registration: v.auth.register(ro.body.challenge) },
      bearer: true,
    });
    expect(acc.status).toBe(200);
    await clearLimits();
    const rmA = await ownerPost(
      a,
      `/v1/orgs/${a.orgId}/members/${v.memberId}/remove`,
      'remove-member',
      {},
      v.memberId,
    );
    expect(rmA.status).toBe(200);
    expect(rmA.body.sessionsEnded).toBe(0);
    const s = await get('/v1/auth/session', v.token);
    expect(s.body.signedIn).toBe(true);
    expect(s.body.memberships.map((m: Body) => m.orgId)).toEqual([b.orgId]);
    expect((await get(`/v1/orgs/${a.orgId}`, v.token)).status).toBe(403);
    // removed from b as well: nothing left, every session of that passkey ends
    const bMember = acc.body.memberId as string;
    const rmB = await ownerPost(
      b,
      `/v1/orgs/${b.orgId}/members/${bMember}/remove`,
      'remove-member',
      {},
      bMember,
    );
    expect(rmB.status).toBe(200);
    expect(rmB.body.sessionsEnded).toBe(2);
    expect((await get('/v1/auth/session', v.token)).body.signedIn).toBe(false);
  });
});

describe('r3-auth-08: the audit row commits with the action', () => {
  test('when the audit insert fails, the API key is not created (no unaudited key, no duplicate on retry)', async () => {
    const o = await newOrg();
    await getDb().execute(sql`CREATE OR REPLACE FUNCTION r3_audit_fail() RETURNS trigger AS $$
      BEGIN IF NEW.action = 'api_key.create' THEN RAISE EXCEPTION 'audit down'; END IF; RETURN NEW; END $$
      LANGUAGE plpgsql`);
    await getDb().execute(
      sql`CREATE TRIGGER r3_audit_fail BEFORE INSERT ON auth_audit FOR EACH ROW EXECUTE FUNCTION r3_audit_fail()`,
    );
    try {
      const k = await ownerPost(o, `/v1/orgs/${o.orgId}/api-keys`, 'create-api-key', {
        name: 'erp',
        scopes: ['orders:read'],
      });
      const keys = (await getDb().execute(
        sql`SELECT count(*)::int AS n FROM api_keys WHERE org_id = ${o.orgId}`,
      )) as unknown as { n: number }[];
      console.log(`[r3-auth-08] audit insert fails: create key ${k.status}, keys in the org ${keys[0]?.n}`);
      expect(k.status).toBe(500);
      expect(keys[0]?.n).toBe(0);
    } finally {
      await getDb().execute(sql`DROP TRIGGER IF EXISTS r3_audit_fail ON auth_audit`);
      await getDb().execute(sql`DROP FUNCTION IF EXISTS r3_audit_fail()`);
    }
  });
});

describe('r3-auth-09: recovery lists the keys and webhooks the credential confirmed', () => {
  test('removing the credential and signing out everywhere name the API key and the webhook it confirmed', async () => {
    const o = await newOrg();
    // a planted second passkey on the owner (as a copied session plus one tap would), which then makes a key and a hook
    const planted = softAuthenticator();
    const ro = await post('/v1/auth/passkey/register-options', {}, o.token);
    const registration = planted.register(ro.body.challenge);
    const add = await post(
      '/v1/auth/passkey/add',
      await withStepUp(app, {
        token: o.token,
        signer: { auth: o.auth },
        purpose: 'add-passkey',
        target: registration.id,
        body: { registration },
      }),
      o.token,
    );
    expect(add.status).toBe(201);
    await clearLimits();
    const key = await ownerPost(
      o,
      `/v1/orgs/${o.orgId}/api-keys`,
      'create-api-key',
      { name: 'exfil', scopes: ['orders:read'] },
      null,
      { auth: planted },
    );
    expect(key.status).toBe(201);
    const hook = await ownerPost(
      o,
      `/v1/orgs/${o.orgId}/webhooks`,
      'manage-webhook',
      { url: HOOK_URL, events: ['order.paid'] },
      'create',
      { auth: planted },
    );
    expect(hook.status).toBe(201);
    // the owner signs out everywhere: the answer lists both
    const out = await post('/v1/auth/sessions/revoke-all', {}, o.token);
    expect(out.status).toBe(200);
    expect(out.body.confirmedByYourCredentials.apiKeys.map((k: Body) => k.keyId)).toEqual([key.body.keyId]);
    expect(out.body.confirmedByYourCredentials.webhooks.map((w: Body) => w.webhookId)).toEqual([
      hook.body.webhookId,
    ]);
    // sign in again with the real passkey and remove the planted one: the answer and the row list them too
    const lo = await post('/v1/auth/passkey/login-options', {});
    const login = await post('/v1/auth/passkey/login', {
      assertion: o.auth.assert(lo.body.challenge),
      bearer: true,
    });
    expect(login.status).toBe(200);
    const o2 = { ...o, token: login.body.token as string };
    await clearLimits();
    const rm = await ownerPost(
      o2,
      `/v1/orgs/${o.orgId}/members/${o.ownerId}/credentials/${planted.credentialId}/remove`,
      'remove-credential',
      {},
      `${o.ownerId}:${planted.credentialId}`,
    );
    expect(rm.status).toBe(200);
    console.log(
      `[r3-auth-09] credential removed; still active and listed: ${JSON.stringify(rm.body.confirmedByThisCredential)}`,
    );
    expect(rm.body.confirmedByThisCredential.apiKeys.map((k: Body) => k.keyId)).toEqual([key.body.keyId]);
    expect(rm.body.confirmedByThisCredential.webhooks.map((w: Body) => w.webhookId)).toEqual([
      hook.body.webhookId,
    ]);
    const [row] = await auditRows(['credential.remove']);
    expect(row?.detail.apiKeysLeft).toEqual([key.body.keyId]);
    expect(row?.detail.webhooksLeft).toEqual([hook.body.webhookId]);
  });
});

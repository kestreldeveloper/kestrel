// r2-ops-01 regression (round 2 review PoCs passkey-add-persistence and skeptic-approver-passkey-plant, flipped to
// assert the safe behaviour). A session alone never adds a credential or performs an owner action: the request must
// carry a step-up proof from a credential the member already holds, bound to that exact action and session. Also:
// credential list and removal (never the last), sign out everywhere, the audit rows and the notice, and the JSON
// content type rule (415).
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
import { auditDeps } from './audit';
import { authSettings, SIWE_STATEMENTS } from './service';
import { type StepUpSigner, withStepUp } from './stepup.testkit';

const app = createApp();
const ORIGIN = 'http://localhost:3000';
const real = { rpId: authSettings.rpId, origins: authSettings.origins, notify: auditDeps.notify };
// biome-ignore lint/suspicious/noExplicitAny: loose bodies
type Body = Record<string, any>;
type Res = { status: number; body: Body };
async function call(
  method: string,
  path: string,
  body?: unknown,
  token?: string,
  ip = '198.51.100.9',
): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-for': ip };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Body };
}
const post = (p: string, b: unknown = {}, t?: string, ip?: string) => call('POST', p, b, t, ip);
const get = (p: string, t?: string) => call('GET', p, undefined, t);
const clearLimits = async () => {
  const keys = await getRedis().keys('rl:*');
  if (keys.length) await getRedis().del(...keys);
};
let notices: { key: string; details: Record<string, unknown> }[] = [];

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  authSettings.rpId = () => 'localhost';
  authSettings.origins = () => [ORIGIN];
  notices = [];
  auditDeps.notify = async (key, _m, details) => {
    notices.push({ key, details });
    return true;
  };
  await getDb().execute(
    sql`TRUNCATE auth_audit, approvals, approval_requests, api_keys, auth_sessions, member_credentials, org_policies, org_members, orgs CASCADE`,
  );
  await clearLimits();
});
afterEach(() => {
  authSettings.rpId = real.rpId;
  authSettings.origins = real.origins;
  auditDeps.notify = real.notify;
});
afterAll(closeRedis);
afterAll(closeDb);

async function newOrg(name = 'Acme', auth: SoftAuthenticator = softAuthenticator()) {
  const o = await post('/v1/auth/passkey/register-options', { label: 'owner' });
  const org = await post('/v1/orgs', {
    name,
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

/** An owner action with a step-up from `signer` (the owner's passkey by default). */
async function ownerPost(
  o: Org,
  path: string,
  purpose: Parameters<typeof withStepUp>[1]['purpose'],
  body: Record<string, unknown>,
  extra: { target?: string; signer?: StepUpSigner; token?: string } = {},
) {
  const token = extra.token ?? o.token;
  // on a build without step-up (the PoC baseline) the options route is absent: send the plain body there
  const signed = await withStepUp(app, {
    token,
    signer: extra.signer ?? { auth: o.auth },
    purpose,
    orgId: o.orgId,
    target: extra.target ?? null,
    body,
  }).catch((e: Error) => {
    if (String(e.message).startsWith('step-up options 404')) return body;
    throw e;
  });
  return post(path, signed, token);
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

/** Adds a backup passkey with a step-up from `prover`. */
async function addPasskey(token: string, prover: SoftAuthenticator, fresh = softAuthenticator()) {
  const ro = await post('/v1/auth/passkey/register-options', {}, token);
  const registration = fresh.register(ro.body.challenge);
  const body = await withStepUp(app, {
    token,
    signer: { auth: prover },
    purpose: 'add-passkey',
    target: registration.id,
    body: { registration },
  });
  return { res: await post('/v1/auth/passkey/add', body, token), fresh };
}

async function loginWith(auth: SoftAuthenticator) {
  const lo = await post('/v1/auth/passkey/login-options', { credentialId: auth.credentialId });
  return post('/v1/auth/passkey/login', { assertion: auth.assert(lo.body.challenge), bearer: true });
}

const auditCount = async (action: string) =>
  (
    (await getDb().execute(
      sql`SELECT count(*)::int AS n FROM auth_audit WHERE action = ${action}`,
    )) as unknown as {
      n: number;
    }[]
  )[0]?.n ?? 0;

describe('r2-ops-01: a session alone cannot add a credential', () => {
  test('review PoC: a copied fresh session cannot plant a lasting passkey on every membership', async () => {
    const victim = await newOrg('Victim A');
    const token = victim.token;
    // the attacker holds only the token: options, its own soft authenticator, /passkey/add without a step-up
    const attacker = softAuthenticator();
    const opts = await post('/v1/auth/passkey/register-options', {}, token, '203.0.113.50');
    const registration = attacker.register(opts.body.challenge);
    const added = await post('/v1/auth/passkey/add', { registration }, token, '203.0.113.50');
    // nor with a step-up signed by its own authenticator (not a credential of the victim)
    const so = await post(
      '/v1/auth/step-up/options',
      { purpose: 'add-passkey', target: registration.id, body: { registration } },
      token,
      '203.0.113.50',
    );
    const selfProved = await post(
      '/v1/auth/passkey/add',
      {
        registration,
        stepUp: { assertion: attacker.assert(so.body.publicKey?.challenge ?? 'AAAAAAAAAAAAAAAAAAAAAA') },
      },
      token,
      '203.0.113.50',
    );
    await post('/v1/auth/logout', {}, token);
    const login = await loginWith(attacker);
    console.log(
      `[r2-ops-01] add with the token only: ${added.status} ${added.body.error?.code}; with the attacker's own assertion: ${selfProved.status}; ` +
        `attacker passkey login: ${login.status}; credential.add audit rows: ${await auditCount('credential.add')}`,
    );
    expect(added.status).toBe(403);
    expect(added.body.error.code).toBe('REAUTH_REQUIRED');
    expect(selfProved.status).toBe(403);
    expect(login.status).not.toBe(200);
    expect(await auditCount('credential.add')).toBe(0);
  });

  test('skeptic PoC: an owner session alone cannot make an API key or an owner wallet', async () => {
    const o = await newOrg();
    const key = await post(`/v1/orgs/${o.orgId}/api-keys`, { name: 'x', scopes: ['orders:write'] }, o.token);
    const evil = privateKeyToAccount(generatePrivateKey());
    const evilOwner = await post(
      `/v1/orgs/${o.orgId}/members`,
      { role: 'owner', wallet: evil.address },
      o.token,
    );
    const policy = await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 0 }, o.token);
    console.log(
      `[skeptic r2-ops-01] owner session alone: api-key ${key.status}, attacker wallet as owner ${evilOwner.status}, policy ${policy.status}`,
    );
    expect(key.status).toBe(403);
    expect(key.body.error.code).toBe('REAUTH_REQUIRED');
    expect(evilOwner.status).toBe(403);
    expect(policy.status).toBe(403);
    expect((await get(`/v1/orgs/${o.orgId}/members`, o.token)).body.members).toHaveLength(1);
  });

  test('skeptic PoC: a copied approver session cannot become a lasting approval vote (planted passkey cannot approve)', async () => {
    const o = await newOrg();
    const appr = await invite(o, 'approver');
    const buyer = await invite(o, 'buyer');
    expect(
      (
        await ownerPost(o, `/v1/orgs/${o.orgId}/policy`, 'set-policy', {
          approvalThreshold: 1,
          approvalAboveUsd: '100',
        })
      ).status,
    ).toBe(200);
    const ask = await post(
      `/v1/orgs/${o.orgId}/approvals`,
      {
        buyer: '0x1111111111111111111111111111111111111111',
        productId: 'visa-us-virtual',
        amountUsd: '900',
        recipientEmail: 'x@example.com',
      },
      buyer.token,
    );
    expect(ask.body.decision).toBe('needs_approval');
    const id = ask.body.approvalRequestId as string;

    // the copied approver token plants a passkey: refused without a step-up from the approver's own passkey
    const attacker = softAuthenticator();
    const ro = await post('/v1/auth/passkey/register-options', {}, appr.token);
    const added = await post(
      '/v1/auth/passkey/add',
      { registration: attacker.register(ro.body.challenge) },
      appr.token,
    );
    await post('/v1/auth/logout', {}, appr.token);
    const login = await loginWith(attacker);
    // even with a session of its own, the attacker's passkey is no credential of the approver
    const opts = await post(`/v1/orgs/${o.orgId}/approvals/${id}/options`, {}, login.body.token);
    const approved = await post(
      `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
      { assertion: attacker.assert(opts.body.challenge ?? 'AAAAAAAAAAAAAAAAAAAAAA') },
      login.body.token,
    );
    console.log(
      `[skeptic r2-ops-01] approver token: /passkey/add ${added.status}; planted-passkey login ${login.status}; approve ${approved.status}`,
    );
    expect(added.status).toBe(403);
    expect(login.status).not.toBe(200);
    expect(approved.status).not.toBe(200);
    // the real approver still approves with their own passkey
    const relog = await loginWith(appr.auth);
    const o2 = await post(`/v1/orgs/${o.orgId}/approvals/${id}/options`, {}, relog.body.token);
    const ok = await post(
      `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
      { assertion: appr.auth.assert(o2.body.challenge) },
      relog.body.token,
    );
    expect(ok.status).toBe(200);
  });
});

describe('the step-up itself', () => {
  test('a backup passkey with a step-up: added, audited, noticed; it signs in', async () => {
    const o = await newOrg();
    const { res, fresh } = await addPasskey(o.token, o.auth);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ credentialId: fresh.credentialId, memberships: 1 });
    expect((await loginWith(fresh)).status).toBe(200);
    expect(await auditCount('credential.add')).toBe(1);
    expect(notices.map((n) => n.key)).toEqual([
      `credential-added:${o.orgId}:${o.ownerId}:${fresh.credentialId.slice(0, 16)}`,
    ]);
    const audit = await get(`/v1/orgs/${o.orgId}/audit`, o.token);
    expect(audit.body.events[0]).toMatchObject({
      action: 'credential.add',
      targetMemberId: o.ownerId,
      proof: `passkey:${o.auth.credentialId}`,
    });
  });

  test('the new passkey joins only the memberships of the credential that proved it', async () => {
    const person = softAuthenticator();
    const a = await newOrg('A', person);
    await clearLimits();
    const b = await newOrg('B', person); // the same passkey owns two orgs
    // a second passkey Q on both, then Q removed from B: Q is in A only
    const { res, fresh: q } = await addPasskey(a.token, person);
    expect(res.body.memberships).toBe(2);
    const rm = await ownerPost(
      b,
      `/v1/orgs/${b.orgId}/members/${b.ownerId}/credentials/${q.credentialId}/remove`,
      'remove-credential',
      {},
      { target: `${b.ownerId}:${q.credentialId}` },
    );
    expect(rm.status).toBe(200);
    await clearLimits();
    // the session is the passkey in A and B, the proof is Q (A only): the new passkey joins A only
    const third = await addPasskey(a.token, q);
    expect(third.res.status).toBe(201);
    expect(third.res.body.memberships).toBe(1);
    const login = await loginWith(third.fresh);
    expect(login.body.memberships.map((m: Body) => m.orgId)).toEqual([a.orgId]);
  });

  test('a proof is single use, bound to the body, the target and the session', async () => {
    const o = await newOrg();
    const body = { name: 'ci', scopes: ['orders:read'] };
    const signed = await withStepUp(app, {
      token: o.token,
      signer: { auth: o.auth },
      purpose: 'create-api-key',
      orgId: o.orgId,
      body,
    });
    // another body (more scopes) with this proof: refused, and the proof is spent
    const wider = await post(
      `/v1/orgs/${o.orgId}/api-keys`,
      { ...signed, scopes: ['orders:read', 'orders:write'] },
      o.token,
    );
    expect(wider.status).toBe(403);
    expect((await post(`/v1/orgs/${o.orgId}/api-keys`, signed, o.token)).status).toBe(403);
    // a proof made for another purpose (set-policy) is refused at api-keys
    const forPolicy = await withStepUp(app, {
      token: o.token,
      signer: { auth: o.auth },
      purpose: 'set-policy',
      orgId: o.orgId,
      body,
    });
    expect((await post(`/v1/orgs/${o.orgId}/api-keys`, forPolicy, o.token)).status).toBe(403);
    // a proof asked for by another session of the same owner is refused on this one
    await clearLimits();
    const other = (await loginWith(o.auth)).body.token as string;
    const fromOther = await withStepUp(app, {
      token: other,
      signer: { auth: o.auth },
      purpose: 'create-api-key',
      orgId: o.orgId,
      body,
    });
    expect((await post(`/v1/orgs/${o.orgId}/api-keys`, fromOther, o.token)).status).toBe(403);
    // the right one works once, then is spent
    const good = await withStepUp(app, {
      token: o.token,
      signer: { auth: o.auth },
      purpose: 'create-api-key',
      orgId: o.orgId,
      body,
    });
    expect((await post(`/v1/orgs/${o.orgId}/api-keys`, good, o.token)).status).toBe(201);
    expect((await post(`/v1/orgs/${o.orgId}/api-keys`, good, o.token)).status).toBe(403);
    expect(await auditCount('api_key.create')).toBe(1);
  });

  test('an owner proves with their own credential only, in their own org', async () => {
    const o = await newOrg();
    const appr = await invite(o, 'approver');
    // the owner's session with the approver's passkey: not the acting member's credential
    const r = await ownerPost(
      o,
      `/v1/orgs/${o.orgId}/members/${appr.memberId}/role`,
      'set-role',
      { role: 'owner' },
      {
        target: appr.memberId,
        signer: { auth: appr.auth },
      },
    ).catch((e: Error) => ({ status: 0, body: { error: e.message } }));
    // the options offer only the owner's passkeys; an approver assertion is refused either way
    expect(r.status === 0 || r.status === 403).toBe(true);
    // with the owner's passkey: changed and audited
    const ok = await ownerPost(
      o,
      `/v1/orgs/${o.orgId}/members/${appr.memberId}/role`,
      'set-role',
      { role: 'buyer' },
      {
        target: appr.memberId,
      },
    );
    expect(ok.status).toBe(200);
    expect(await auditCount('member.role')).toBe(1);
    // a proof for one member's role does not change another's
    const buyer = await invite(o, 'buyer');
    const forAppr = await withStepUp(app, {
      token: o.token,
      signer: { auth: o.auth },
      purpose: 'set-role',
      orgId: o.orgId,
      target: appr.memberId,
      body: { role: 'owner' },
    });
    expect((await post(`/v1/orgs/${o.orgId}/members/${buyer.memberId}/role`, forAppr, o.token)).status).toBe(
      403,
    );
  });

  test('a wallet member steps up with an add-passkey wallet message; a sign-in message is refused', async () => {
    const o = await newOrg();
    const account = privateKeyToAccount(generatePrivateKey());
    const add = await ownerPost(o, `/v1/orgs/${o.orgId}/members`, 'add-member', {
      role: 'approver',
      wallet: account.address,
    });
    expect(add.status).toBe(201);
    expect(notices.some((n) => n.key.startsWith(`credential-added:${o.orgId}:${add.body.memberId}`))).toBe(
      true,
    );
    const n = await post('/v1/auth/wallet/nonce', { purpose: 'sign-in' });
    const msg = createSiweMessage({
      domain: 'localhost:3000',
      address: account.address,
      statement: SIWE_STATEMENTS['sign-in'],
      uri: ORIGIN,
      version: '1',
      chainId: config.CHAIN_ID,
      nonce: n.body.nonce,
      issuedAt: new Date(),
    });
    const login = await post('/v1/auth/wallet/login', {
      message: msg,
      signature: await account.signMessage({ message: msg }),
      bearer: true,
    });
    expect(login.status).toBe(200);
    const token = login.body.token as string;
    // the public nonce route never issues a step-up purpose
    expect((await post('/v1/auth/wallet/nonce', { purpose: 'add-passkey' })).status).toBe(400);
    const fresh = softAuthenticator();
    const ro = await post('/v1/auth/passkey/register-options', {}, token);
    const registration = fresh.register(ro.body.challenge);
    // a sign-in message (wrong statement and nonce purpose) as the step-up: refused
    const n2 = await post('/v1/auth/wallet/nonce', { purpose: 'sign-in' });
    const signIn = createSiweMessage({
      domain: 'localhost:3000',
      address: account.address,
      statement: SIWE_STATEMENTS['sign-in'],
      uri: ORIGIN,
      version: '1',
      chainId: config.CHAIN_ID,
      nonce: n2.body.nonce,
      issuedAt: new Date(),
    });
    const bad = await post(
      '/v1/auth/passkey/add',
      {
        registration,
        stepUp: { message: signIn, signature: await account.signMessage({ message: signIn }) },
      },
      token,
    );
    expect(bad.status).toBe(403);
    const body = await withStepUp(app, {
      token,
      signer: { account },
      purpose: 'add-passkey',
      target: registration.id,
      body: { registration },
    });
    const ok = await post('/v1/auth/passkey/add', body, token);
    expect(ok.status).toBe(201);
    await clearLimits();
    expect((await loginWith(fresh)).status).toBe(200);
  });
});

describe('credentials: list, remove (never the last), sign out everywhere', () => {
  test('deleting the last credential is refused; one of two is removed and its sessions end', async () => {
    const o = await newOrg();
    const path = (id: string) => `/v1/orgs/${o.orgId}/members/${o.ownerId}/credentials/${id}`;
    const last = await withStepUp(app, {
      token: o.token,
      signer: { auth: o.auth },
      purpose: 'remove-credential',
      orgId: o.orgId,
      target: `${o.ownerId}:${o.auth.credentialId}`,
    });
    const refused = await call('DELETE', path(o.auth.credentialId), last, o.token);
    expect(refused.status).toBe(409);
    expect(
      (await get(`/v1/orgs/${o.orgId}/members/${o.ownerId}/credentials`, o.token)).body.credentials,
    ).toHaveLength(1);

    const { fresh } = await addPasskey(o.token, o.auth);
    await clearLimits();
    const freshSession = (await loginWith(fresh)).body.token as string;
    const list = await get(`/v1/orgs/${o.orgId}/members/${o.ownerId}/credentials`, o.token);
    expect(list.body.credentials.map((c: Body) => c.id).sort()).toEqual(
      [o.auth.credentialId, fresh.credentialId].sort(),
    );
    // removal without a step-up: refused
    expect((await call('DELETE', path(fresh.credentialId), {}, o.token)).status).toBe(403);
    const signed = await withStepUp(app, {
      token: o.token,
      signer: { auth: o.auth },
      purpose: 'remove-credential',
      orgId: o.orgId,
      target: `${o.ownerId}:${fresh.credentialId}`,
    });
    const gone = await call('DELETE', path(fresh.credentialId), signed, o.token);
    expect(gone.status).toBe(200);
    expect(gone.body.sessionsEnded).toBe(1);
    expect((await get('/v1/auth/session', freshSession)).body.signedIn).toBe(false);
    expect(await auditCount('credential.remove')).toBe(1);
  });

  test('a member removes only their own; an owner removes a member credential', async () => {
    const o = await newOrg();
    const buyer = await invite(o, 'buyer');
    const { fresh } = await addPasskey(buyer.token, buyer.auth);
    // the buyer cannot touch the owner's credentials
    expect((await get(`/v1/orgs/${o.orgId}/members/${o.ownerId}/credentials`, buyer.token)).status).toBe(403);
    // the owner removes the buyer's backup passkey (owner's own step-up)
    const r = await ownerPost(
      o,
      `/v1/orgs/${o.orgId}/members/${buyer.memberId}/credentials/${fresh.credentialId}/remove`,
      'remove-credential',
      {},
      { target: `${buyer.memberId}:${fresh.credentialId}` },
    );
    expect(r.status).toBe(200);
    // the buyer sees the removal in the audit list
    const audit = await get(`/v1/orgs/${o.orgId}/audit`, buyer.token);
    expect(audit.body.events.map((e: Body) => e.action)).toContain('credential.remove');
  });

  test('sign out everywhere ends the sessions of every credential of the person', async () => {
    const o = await newOrg();
    const { fresh } = await addPasskey(o.token, o.auth);
    await clearLimits();
    const s2 = (await loginWith(fresh)).body.token as string;
    const s3 = (await loginWith(o.auth)).body.token as string;
    const r = await post('/v1/auth/sessions/revoke-all', {}, s3);
    expect(r.status).toBe(200);
    expect(r.body.sessionsEnded).toBe(3);
    for (const t of [o.token, s2, s3]) expect((await get('/v1/auth/session', t)).body.signedIn).toBe(false);
    expect(await auditCount('sessions.revoke_all')).toBe(1);
  });
});

test('a JSON route refuses any other content type (415); a request with no body still reads as empty', async () => {
  const r = await app.request('/v1/auth/passkey/login-options', {
    method: 'POST',
    headers: { 'content-type': 'text/plain', 'x-forwarded-for': '198.51.100.9' },
    body: '{}',
  });
  expect(r.status).toBe(415);
  const form = await app.request('/v1/auth/wallet/nonce', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '198.51.100.9' },
    body: 'purpose=sign-in',
  });
  expect(form.status).toBe(415);
  const none = await app.request('/v1/auth/wallet/nonce', {
    method: 'POST',
    headers: { 'x-forwarded-for': '198.51.100.9' },
  });
  expect(none.status).toBe(200);
  const charset = await app.request('/v1/auth/wallet/nonce', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-forwarded-for': '198.51.100.9' },
    body: '{}',
  });
  expect(charset.status).toBe(200);
});

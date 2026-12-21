// r1b-access-03 regression (the review PoC poc03-passkey-userid, extended) and r1b-access-07 (SIWE purpose).
// Every passkey registration gets its own random WebAuthn user handle (user.id), never the label: platform passkey
// managers replace a discoverable credential with the same (rpId, user.id), so a shared handle let one registration
// silently overwrite another. A signed-in member's passkeys are sent as excludeCredentials, and a member can add a
// second (backup) passkey. A wallet message signed for one purpose cannot be spent on another.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { closeRedis, getRedis } from '../../lib/redis';
import { softAuthenticator } from '../accounts/testkit';
import { authSettings } from './service';
import { withStepUp } from './stepup.testkit';

const app = createApp();
const ORIGIN = 'http://localhost:3000';
const real = { rpId: authSettings.rpId, origins: authSettings.origins };
// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely in tests
type Body = Record<string, any>;

async function post(
  path: string,
  body: unknown = {},
  token?: string,
): Promise<{ status: number; body: Body }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-forwarded-for': '198.51.100.9',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Body };
}

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  authSettings.rpId = () => 'localhost';
  authSettings.origins = () => [ORIGIN];
  await getDb().execute(
    sql`TRUNCATE auth_sessions, member_credentials, org_policies, org_members, orgs CASCADE`,
  );
  const keys = await getRedis().keys('rl:*');
  if (keys.length) await getRedis().del(...keys);
});
afterEach(() => {
  authSettings.rpId = real.rpId;
  authSettings.origins = real.origins;
});
afterAll(closeRedis);
afterAll(closeDb);

test('two registrations never share a WebAuthn user handle (review PoC)', async () => {
  const a = (await post('/v1/auth/passkey/register-options', {})).body;
  const b = (await post('/v1/auth/passkey/register-options', {})).body;
  const c = (await post('/v1/auth/passkey/register-options', { label: 'Finance' })).body;
  const d = (await post('/v1/auth/passkey/register-options', { label: 'Finance' })).body;
  console.log(
    `[r1b-access-03] user.id (default label) = ${a.user.id} / ${b.user.id}; label "Finance" = ${c.user.id} / ${d.user.id}`,
  );
  expect(a.user.id).not.toBe(b.user.id);
  expect(c.user.id).not.toBe(d.user.id);
  // 32 random bytes (43 base64url characters); the label is only the shown name
  expect(Buffer.from(a.user.id, 'base64url')).toHaveLength(32);
  expect(c.user.name).toBe('Finance');
  expect(c.user.id).not.toBe(Buffer.from('Finance').toString('base64url'));
});

test('a signed-in member gets excludeCredentials and can add a second passkey', async () => {
  const first = softAuthenticator();
  const opts = await post('/v1/auth/passkey/register-options', { label: 'owner' });
  const org = await post('/v1/orgs', {
    name: 'Acme',
    credential: { kind: 'passkey', registration: first.register(opts.body.challenge) },
    bearer: true,
  });
  expect(org.status).toBe(201);
  const token = org.body.session.token as string;

  // signed in: the passkey the member already has is excluded; ids the client sends are excluded too
  const more = await post(
    '/v1/auth/passkey/register-options',
    { exclude: ['AAAAAAAAAAAAAAAAAAAAAA'] },
    token,
  );
  const excluded = (more.body.excludeCredentials as { id: string }[]).map((x) => x.id).sort();
  expect(excluded).toEqual(['AAAAAAAAAAAAAAAAAAAAAA', first.credentialId].sort());

  // a second passkey joins the membership (confirmed by the first one, r2-ops-01), and signs in to the same org
  const second = softAuthenticator();
  const registration = second.register(more.body.challenge);
  const added = await post(
    '/v1/auth/passkey/add',
    await withStepUp(app, {
      token,
      signer: { auth: first },
      purpose: 'add-passkey',
      target: registration.id,
      body: { registration },
    }),
    token,
  );
  expect(added.status).toBe(201);
  expect(added.body).toEqual({ credentialId: second.credentialId, memberships: 1 });
  const lo = await post('/v1/auth/passkey/login-options', { credentialId: second.credentialId });
  const login = await post('/v1/auth/passkey/login', {
    assertion: second.assert(lo.body.challenge),
    bearer: true,
  });
  expect(login.status).toBe(200);
  expect(login.body.memberships.map((m: Body) => m.orgId)).toEqual([org.body.org.orgId]);

  // without a session nothing is added
  const anon = await post('/v1/auth/passkey/register-options', {});
  const third = softAuthenticator();
  expect(
    (await post('/v1/auth/passkey/add', { registration: third.register(anon.body.challenge) })).status,
  ).toBe(401);
});

test('adding a passkey needs a step-up, not a fresh sign-in (r2-ops-01 replaced the 15-minute rule)', async () => {
  const first = softAuthenticator();
  const opts = await post('/v1/auth/passkey/register-options', {});
  const org = await post('/v1/orgs', {
    name: 'Acme',
    credential: { kind: 'passkey', registration: first.register(opts.body.challenge) },
    bearer: true,
  });
  const token = org.body.session.token as string;
  // fresh session, no step-up: refused
  const more = await post('/v1/auth/passkey/register-options', {}, token);
  const r = await post(
    '/v1/auth/passkey/add',
    { registration: softAuthenticator().register(more.body.challenge) },
    token,
  );
  expect(r.status).toBe(403);
  expect(r.body.error.code).toBe('REAUTH_REQUIRED');
  // an old session with a step-up from the member's passkey: added
  await getDb().execute(sql`UPDATE auth_sessions SET created_at = now() - interval '16 minutes'`);
  const again = await post('/v1/auth/passkey/register-options', {}, token);
  const registration = softAuthenticator().register(again.body.challenge);
  const ok = await post(
    '/v1/auth/passkey/add',
    await withStepUp(app, {
      token,
      signer: { auth: first },
      purpose: 'add-passkey',
      target: registration.id,
      body: { registration },
    }),
    token,
  );
  expect(ok.status).toBe(201);
});

async function walletMessage(purpose: 'sign-in' | 'create-org' | 'accept-invite') {
  const account = privateKeyToAccount(generatePrivateKey());
  const n = await post('/v1/auth/wallet/nonce', { purpose });
  expect(n.body.purpose).toBe(purpose);
  const message = createSiweMessage({
    domain: 'localhost:3000',
    address: account.address,
    statement: n.body.statement,
    uri: ORIGIN,
    version: '1',
    chainId: config.CHAIN_ID,
    nonce: n.body.nonce,
    issuedAt: new Date(),
  });
  return { message, signature: await account.signMessage({ message }) };
}

test('r1b-access-07: a wallet message signed to sign in cannot create an organization, and the reverse', async () => {
  const signIn = await walletMessage('sign-in');
  const asOrg = await post('/v1/orgs', {
    name: 'W',
    credential: { kind: 'wallet', ...signIn },
    bearer: true,
  });
  expect(asOrg.status).toBe(401);

  const create = await walletMessage('create-org');
  expect((await post('/v1/auth/wallet/login', create)).status).toBe(401);
  // the refusal above spent nothing that matters: a fresh create-org message works on its own route
  const ok = await post('/v1/orgs', {
    name: 'W',
    credential: { kind: 'wallet', ...(await walletMessage('create-org')) },
    bearer: true,
  });
  expect(ok.status).toBe(201);

  // an invite-accept message is refused by sign-in too
  expect((await post('/v1/auth/wallet/login', await walletMessage('accept-invite'))).status).toBe(401);
  // a message with the create-org statement on a sign-in nonce is refused at /v1/orgs (nonce purpose bound)
  const account = privateKeyToAccount(generatePrivateKey());
  const n = await post('/v1/auth/wallet/nonce', { purpose: 'sign-in' });
  const mixed = createSiweMessage({
    domain: 'localhost:3000',
    address: account.address,
    statement: 'Create an organization on Kestrel.',
    uri: ORIGIN,
    version: '1',
    chainId: config.CHAIN_ID,
    nonce: n.body.nonce,
    issuedAt: new Date(),
  });
  const r = await post('/v1/orgs', {
    name: 'W',
    credential: { kind: 'wallet', message: mixed, signature: await account.signMessage({ message: mixed }) },
    bearer: true,
  });
  expect(r.status).toBe(401);
});

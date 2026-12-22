import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import fixture from '../../../test/fixtures/relay-quote-usdg-bsc';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { apiKeys, orders, orgPolicies } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { softAuthenticator } from '../accounts/testkit';
import { authSettings, SIWE_STATEMENT, SIWE_STATEMENTS, type SiwePurpose } from '../auth/service';
import { type StepUpSigner, signOwnerAction } from '../auth/stepup.testkit';
import { depositoryAbi } from '../checkout/guard';
import { checkoutSettings } from '../checkout/service';
import { type RelayQuote, RelayQuoteResponse, relayDeps } from '../relay/client';
import { orderSubjectHash } from './approvals';
import { DEFAULT_POLICY } from './policy';
import { getPolicy, setPolicy } from './repository';

const ORIGIN = 'http://localhost:3000';
const USDG = config.USDG_ADDRESS.toLowerCase();
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const FEE_SAFE = '0x3333333333333333333333333333333333333333';
const BUYER = '0x1111111111111111111111111111111111111111';

/** The live Relay quote rebuilt for another buyer, recipient and amount (as in the checkout tests). */
function quoteFor(p: { buyer: string; recipient: string; outUnits: bigint; amountIn: bigint }): RelayQuote {
  // biome-ignore lint/suspicious/noExplicitAny: fixture surgery
  const q = RelayQuoteResponse.parse(structuredClone(fixture)) as RelayQuote & { protocol: { v2: any } };
  const v2 = q.protocol.v2;
  q.details.recipient = p.recipient;
  q.details.currencyIn.amount = p.amountIn.toString();
  q.details.currencyOut.amount = p.outUnits.toString();
  v2.paymentDetails.amount = p.amountIn.toString();
  v2.orderData.inputs[0].payment.amount = p.amountIn.toString();
  for (const r of v2.orderData.inputs[0].refunds)
    r.recipient = r.chainId === 'robinhood' ? p.buyer : p.recipient;
  v2.orderData.output.payments[0].recipient = p.recipient;
  v2.orderData.output.payments[0].minimumAmount = p.outUnits.toString();
  const [approve, deposit] = q.steps.map((s) => s.items[0]?.data);
  if (!approve || !deposit) throw new Error('fixture shape');
  approve.data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [DEPOSITORY, p.amountIn],
  });
  deposit.data = encodeFunctionData({
    abi: depositoryAbi,
    functionName: 'depositErc20',
    args: [p.buyer as Hex, USDG as Hex, p.amountIn, v2.orderId],
  });
  return q;
}

const app = createApp();
// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely in tests
type Body = Record<string, any>;
type Res = { status: number; body: Body };
async function call(method: string, path: string, body?: unknown, token?: string): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Body };
}
/** Session tokens whose holder can confirm owner actions (r2-ops-01 step-up): the passkey or wallet behind them. */
const signers = new Map<string, StepUpSigner>();
/** POST; an owner action from a known signer carries its step-up, as the console sends it. */
const post = async (path: string, body: unknown = {}, token?: string): Promise<Res> =>
  call(
    'POST',
    path,
    await signOwnerAction(app, path, body, token, token ? signers.get(token) : undefined),
    token,
  );
const get = (path: string, token?: string) => call('GET', path, undefined, token);

async function clearLimits() {
  const keys = await getRedis().keys('rl:*');
  if (keys.length) await getRedis().del(...keys);
}

/** A new org whose owner signs up with a fresh passkey. */
async function newOrg(name = 'Acme') {
  const auth = softAuthenticator();
  const opts = await post('/v1/auth/passkey/register-options', { label: 'owner' });
  expect(opts.status).toBe(200);
  const res = await post('/v1/orgs', {
    name,
    credential: { kind: 'passkey', registration: auth.register(opts.body.challenge) },
    bearer: true,
  });
  expect(res.status).toBe(201);
  signers.set(res.body.session.token, { auth });
  return {
    auth,
    orgId: res.body.org.orgId as string,
    ownerId: res.body.memberId as string,
    token: res.body.session.token as string,
  };
}

/** An invited member who accepts with a fresh passkey. */
async function passkeyMember(orgId: string, ownerToken: string, role: string) {
  const inv = await post(`/v1/orgs/${orgId}/members`, { role, label: role }, ownerToken);
  expect(inv.status).toBe(201);
  const auth = softAuthenticator();
  const opts = await post('/v1/auth/passkey/register-options', {});
  const acc = await post('/v1/invites/accept', {
    code: inv.body.inviteCode,
    credential: { kind: 'passkey', registration: auth.register(opts.body.challenge) },
    bearer: true,
  });
  expect(acc.status).toBe(200);
  signers.set(acc.body.session.token, { auth });
  return { auth, memberId: acc.body.memberId as string, token: acc.body.session.token as string };
}

async function siwe(account: ReturnType<typeof privateKeyToAccount>, purpose: SiwePurpose = 'sign-in') {
  const n = await post('/v1/auth/wallet/nonce', { purpose });
  const message = createSiweMessage({
    domain: 'localhost:3000',
    address: account.address,
    statement: SIWE_STATEMENTS[purpose],
    uri: ORIGIN,
    version: '1',
    chainId: config.CHAIN_ID,
    nonce: n.body.nonce,
    issuedAt: new Date(),
  });
  return { message, signature: await account.signMessage({ message }) };
}

/** A wallet member added by the owner, then signed in with a wallet message. */
async function walletMember(orgId: string, ownerToken: string, role: string) {
  const account = privateKeyToAccount(generatePrivateKey());
  const add = await post(`/v1/orgs/${orgId}/members`, { role, wallet: account.address }, ownerToken);
  expect(add.status).toBe(201);
  expect(add.body.inviteCode).toBeNull();
  const login = await post('/v1/auth/wallet/login', { ...(await siwe(account)), bearer: true });
  expect(login.status).toBe(200);
  signers.set(login.body.token, { account });
  return { account, memberId: add.body.memberId as string, token: login.body.token as string };
}

const order = (amountUsd: string, extra: Record<string, unknown> = {}) => ({
  buyer: BUYER,
  productId: 'visa-us-virtual',
  amountUsd,
  recipientEmail: 'pat@example.com',
  ...extra,
});

const realOrigins = authSettings.origins;
const realRp = authSettings.rpId;
const realFetch = relayDeps.fetch;
const realSafe = checkoutSettings.feeSafe;

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE approvals, approval_requests, api_keys, auth_sessions, batch_rows, batches, webhook_endpoints,
        org_orders, member_credentials, org_policies, org_members, orgs, audit_log, refunds, receipts, ledger_entries,
        cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
  );
  const redis = getRedis();
  const keys = [
    ...(await redis.keys('rl:*')),
    ...(await redis.keys('checkout:*')),
    ...(await redis.keys('fraud:vel:*')),
    ...(await redis.keys('orgs:*')),
    ...(await redis.keys('provider:*')),
  ];
  if (keys.length) await redis.del(...keys);
  authSettings.origins = () => [ORIGIN];
  authSettings.rpId = () => 'localhost';
  checkoutSettings.feeSafe = () => FEE_SAFE;
  relayDeps.fetch = async (_url, init) => {
    const b = JSON.parse(String(init?.body));
    const out = BigInt(b.amount);
    return new Response(
      JSON.stringify(
        quoteFor({
          buyer: b.user,
          recipient: b.recipient,
          outUnits: out,
          amountIn: out / 10n ** 12n + 40_000n,
        }),
      ),
      { status: 200 },
    );
  };
});
afterEach(() => {
  authSettings.origins = realOrigins;
  authSettings.rpId = realRp;
  relayDeps.fetch = realFetch;
  checkoutSettings.feeSafe = realSafe;
});
afterAll(closeRedis);
afterAll(closeDb);

describe('sign-in and organizations', () => {
  test('a passkey owner creates an org and is signed in; the registration cannot be replayed', async () => {
    const auth = softAuthenticator();
    const opts = await post('/v1/auth/passkey/register-options', {});
    const reg = auth.register(opts.body.challenge);
    const res = await post('/v1/orgs', {
      name: 'Acme',
      credential: { kind: 'passkey', registration: reg },
      bearer: true,
    });
    expect(res.status).toBe(201);
    expect(res.body.org.orgId).toMatch(/^org_[0-9a-f]{32}$/);
    expect(res.body.org.accountAddress).toBeNull(); // accounts are off by default
    const again = await post('/v1/orgs', {
      name: 'Acme 2',
      credential: { kind: 'passkey', registration: reg },
    });
    expect(again.status).toBe(400);
    expect(again.body.error.message).toContain('expired or was already used');
    const token = res.body.session.token as string;
    const org = await get(`/v1/orgs/${res.body.org.orgId}`, token);
    expect(org.body).toMatchObject({ name: 'Acme', you: { role: 'owner' } });
    const s = await get('/v1/auth/session', token);
    expect(s.body.signedIn).toBe(true);
    expect(s.body.memberships).toHaveLength(1);
    expect((await get(`/v1/orgs/${res.body.org.orgId}/policy`, token)).body.approvalThreshold).toBe(0);
  });

  test('a cookie session works too; logout ends it; no session is 401', async () => {
    const auth = softAuthenticator();
    const opts = await post('/v1/auth/passkey/register-options', {});
    const r = await app.request('/v1/orgs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'C',
        credential: { kind: 'passkey', registration: auth.register(opts.body.challenge) },
      }),
    });
    const cookie = r.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    const { orgId } = ((await r.json()) as { org: { orgId: string } }).org;
    const jar = cookie.split(';')[0] as string;
    const ok = await app.request(`/v1/orgs/${orgId}`, { headers: { cookie: jar } });
    expect(ok.status).toBe(200);
    await app.request('/v1/auth/logout', { method: 'POST', headers: { cookie: jar } });
    expect((await app.request(`/v1/orgs/${orgId}`, { headers: { cookie: jar } })).status).toBe(401);
  });

  test('passkey login: fresh challenge, counter must move', async () => {
    const o = await newOrg();
    const opts = await post('/v1/auth/passkey/login-options', { credentialId: o.auth.credentialId });
    const assertion = o.auth.assert(opts.body.challenge);
    const login = await post('/v1/auth/passkey/login', { assertion, bearer: true });
    expect(login.status).toBe(200);
    expect(login.body.memberships[0]).toMatchObject({ orgId: o.orgId, role: 'owner' });
    expect((await post('/v1/auth/passkey/login', { assertion, bearer: true })).status).toBe(401);
    const opts2 = await post('/v1/auth/passkey/login-options', {});
    const cloned = o.auth.assert(opts2.body.challenge, { keepCounter: true });
    const r = await post('/v1/auth/passkey/login', { assertion: cloned, bearer: true });
    expect(r.status).toBe(401);
    expect(r.body.error.message).toBe('The passkey signature did not verify.');
  });

  test('wallet sign-in: domain, chain and nonce are checked; a nonce works once', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const good = await siwe(account, 'create-org');
    const res = await post('/v1/orgs', { name: 'W', credential: { kind: 'wallet', ...good }, bearer: true });
    expect(res.status).toBe(201);
    expect((await post('/v1/auth/wallet/login', good)).status).toBe(401);
    const n = await post('/v1/auth/wallet/nonce');
    const wrongChain = createSiweMessage({
      domain: 'localhost:3000',
      address: account.address,
      statement: SIWE_STATEMENT,
      uri: ORIGIN,
      version: '1',
      chainId: 1,
      nonce: n.body.nonce,
      issuedAt: new Date(),
    });
    const bad = await post('/v1/auth/wallet/login', {
      message: wrongChain,
      signature: await account.signMessage({ message: wrongChain }),
    });
    expect(bad.status).toBe(401);
    const n2 = await post('/v1/auth/wallet/nonce');
    const evil = createSiweMessage({
      domain: 'evil.example',
      address: account.address,
      statement: SIWE_STATEMENT,
      uri: 'https://evil.example',
      version: '1',
      chainId: config.CHAIN_ID,
      nonce: n2.body.nonce,
      issuedAt: new Date(),
    });
    expect(
      (
        await post('/v1/auth/wallet/login', {
          message: evil,
          signature: await account.signMessage({ message: evil }),
        })
      ).status,
    ).toBe(401);
  });

  test('passkey sign-in refuses until origins and rp id are configured (fail closed)', async () => {
    authSettings.origins = () => [];
    const r = await post('/v1/auth/passkey/register-options', {});
    expect(r.status).toBe(503);
    expect(r.body.error.message).toBe('Passkey sign-in is not set up yet.');
  });

  test('sign-in endpoints are rate limited per IP', async () => {
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await post('/v1/auth/wallet/nonce')).status;
    expect(last).toBe(429);
  });
});

describe('members and roles', () => {
  test('invite with a passkey, add a wallet, change role, remove; the last owner stays', async () => {
    const o = await newOrg();
    const approver = await passkeyMember(o.orgId, o.token, 'approver');
    await clearLimits();
    const buyer = await walletMember(o.orgId, o.token, 'buyer');
    const list = await get(`/v1/orgs/${o.orgId}/members`, buyer.token);
    expect(list.body.members.map((m: { role: string }) => m.role).sort()).toEqual([
      'approver',
      'buyer',
      'owner',
    ]);
    // non-owners cannot manage members
    expect((await post(`/v1/orgs/${o.orgId}/members`, { role: 'viewer' }, approver.token)).status).toBe(403);
    // the same wallet twice is a conflict
    expect(
      (await post(`/v1/orgs/${o.orgId}/members`, { role: 'viewer', wallet: buyer.account.address }, o.token))
        .status,
    ).toBe(409);
    // an invite code works once
    const inv = await post(`/v1/orgs/${o.orgId}/members`, { role: 'viewer' }, o.token);
    await clearLimits();
    const a2 = softAuthenticator();
    const opts = await post('/v1/auth/passkey/register-options', {});
    expect(
      (
        await post('/v1/invites/accept', {
          code: inv.body.inviteCode,
          credential: { kind: 'passkey', registration: a2.register(opts.body.challenge) },
        })
      ).status,
    ).toBe(200);
    const opts2 = await post('/v1/auth/passkey/register-options', {});
    const reuse = await post('/v1/invites/accept', {
      code: inv.body.inviteCode,
      credential: { kind: 'passkey', registration: softAuthenticator().register(opts2.body.challenge) },
    });
    expect(reuse.status).toBe(404);
    // last owner cannot leave or be demoted
    expect((await post(`/v1/orgs/${o.orgId}/members/${o.ownerId}/remove`, {}, o.token)).status).toBe(409);
    expect(
      (await post(`/v1/orgs/${o.orgId}/members/${o.ownerId}/role`, { role: 'viewer' }, o.token)).status,
    ).toBe(409);
    expect(
      (await post(`/v1/orgs/${o.orgId}/members/${approver.memberId}/role`, { role: 'owner' }, o.token))
        .status,
    ).toBe(200);
    expect(
      (await post(`/v1/orgs/${o.orgId}/members/${o.ownerId}/role`, { role: 'viewer' }, o.token)).status,
    ).toBe(200);
    // a removed member loses access at once; with no membership left its sessions end too (r3-auth-04)
    expect(
      (await post(`/v1/orgs/${o.orgId}/members/${buyer.memberId}/remove`, {}, approver.token)).status,
    ).toBe(200);
    expect((await get(`/v1/orgs/${o.orgId}`, buyer.token)).status).toBe(401);
  });

  test('a member of one org cannot read another', async () => {
    const a = await newOrg('A');
    const b = await newOrg('B');
    const r = await get(`/v1/orgs/${b.orgId}/members`, a.token);
    expect(r.status).toBe(403);
    expect(r.body.error.message).toBe('You are not a member of this organization.');
  });
});

describe('policy, approvals and the org checkout path', () => {
  test('owner sets the policy; others cannot; bad policies are refused', async () => {
    const o = await newOrg();
    const buyer = await walletMember(o.orgId, o.token, 'buyer');
    expect((await post(`/v1/orgs/${o.orgId}/policy`, { maxPerCardUsd: '100' }, buyer.token)).status).toBe(
      403,
    );
    expect((await post(`/v1/orgs/${o.orgId}/policy`, { budgetUsd: '100' }, o.token)).status).toBe(400);
    const p = await post(
      `/v1/orgs/${o.orgId}/policy`,
      { maxPerCardUsd: '100', budgetUsd: '500', budgetPeriod: 'week', memoRequired: true },
      o.token,
    );
    expect(p.body).toMatchObject({
      maxPerCardUsd: '100.00',
      budgetUsd: '500.00',
      budgetPeriod: 'week',
      memoRequired: true,
      version: 1,
    });
  });

  test('a save made from an older version is refused with 409 and changes nothing', async () => {
    const o = await newOrg();
    const path = `/v1/orgs/${o.orgId}/policy`;
    const seen = (await get(path, o.token)).body.version;
    const first = await post(
      path,
      { maxPerCardUsd: '100', allowedRegions: ['US'], expectedVersion: seen },
      o.token,
    );
    expect(first.status).toBe(200);
    expect(first.body.version).toBe(seen + 1);
    for (const expectedVersion of [seen, seen + 7, null]) {
      const stale = await post(path, { maxPerCardUsd: '900', expectedVersion }, o.token);
      expect(stale.status).toBe(409);
      expect(stale.body.error.code).toBe('CONFLICT');
    }
    expect((await get(path, o.token)).body).toEqual(first.body);
    const audit = (await get(`/v1/orgs/${o.orgId}/audit`, o.token)).body.events as Body[];
    expect(audit.filter((e) => e.action === 'policy.set')).toHaveLength(1);
    // callers that send no version keep working
    const old = await post(path, { maxPerCardUsd: '200' }, o.token);
    expect(old.body).toMatchObject({ maxPerCardUsd: '200.00', version: seen + 2 });
  });

  test('of two owners saving from one version at once exactly one wins', async () => {
    const o = await newOrg();
    const second = await passkeyMember(o.orgId, o.token, 'owner');
    const path = `/v1/orgs/${o.orgId}/policy`;
    const race = async (expectedVersion: number | null) => {
      const saves = await Promise.all([
        post(path, { maxPerCardUsd: '100', expectedVersion }, o.token),
        post(path, { maxPerCardUsd: '200', expectedVersion }, second.token),
      ]);
      expect(saves.map((s) => s.status).sort()).toEqual([200, 409]);
      const won = saves.find((s) => s.status === 200)?.body as Body;
      expect((await get(path, o.token)).body).toEqual(won);
      return won.version as number;
    };
    expect(await race(0)).toBe(1);
    expect(await race(1)).toBe(2);
    // the same from an organization with no policy (null), and a version is refused when there is none
    await getDb().delete(orgPolicies).where(eq(orgPolicies.orgId, o.orgId));
    expect((await get(path, o.token)).status).toBe(404);
    expect((await post(path, { maxPerCardUsd: '1', expectedVersion: 2 }, o.token)).status).toBe(409);
    expect(await race(null)).toBe(0);
  });

  test('a save that waits on another open save of the same version is refused once that one commits', async () => {
    const o = await newOrg();
    const cap = (usd: bigint) => ({ ...DEFAULT_POLICY, maxPerCardMicros: usd * 1_000_000n });
    let late: Promise<unknown> = Promise.resolve();
    await getDb().transaction(async (tx) => {
      await setPolicy(o.orgId, cap(100n), o.ownerId, tx, 0);
      late = setPolicy(o.orgId, cap(900n), o.ownerId, getDb(), 0).then(
        () => 'saved',
        (e) => e.code,
      );
      await Bun.sleep(100); // the second statement now holds on the first one's row lock
    });
    expect(await late).toBe('CONFLICT');
    expect((await getPolicy(o.orgId))?.maxPerCardMicros).toBe(100_000_000n);
  });

  test('allowed order is built and listed; over the per-card max or without a memo it is refused', async () => {
    const o = await newOrg();
    const buyer = await walletMember(o.orgId, o.token, 'buyer');
    await post(`/v1/orgs/${o.orgId}/policy`, { maxPerCardUsd: '100', memoRequired: true }, o.token);
    const noMemo = await post(`/v1/orgs/${o.orgId}/checkout/quote`, order('50'), buyer.token);
    expect(noMemo.status).toBe(403);
    expect(noMemo.body.error.message).toBe('A memo is required for every order.');
    const big = await post(`/v1/orgs/${o.orgId}/checkout/quote`, order('150', { memo: 'gift' }), buyer.token);
    expect(big.body.error.message).toBe('Each card may carry at most 100.00 USD.');
    const ok = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('50', { memo: 'gift', costCenter: 'SALES' }),
      buyer.token,
    );
    expect(ok.status).toBe(201);
    expect(ok.body.calls).toHaveLength(3);
    const [row] = await getDb().select().from(orders).where(eq(orders.id, ok.body.orderId));
    expect(row?.orgId).toBe(o.orgId);
    const list = await get(`/v1/orgs/${o.orgId}/orders`, o.token);
    expect(list.body.orders).toHaveLength(1);
    expect(list.body.orders[0]).toMatchObject({
      orderId: ok.body.orderId,
      memo: 'gift',
      costCenter: 'SALES',
      memberId: buyer.memberId,
      amountMicros: '50000000',
    });
    // a viewer cannot buy
    const viewer = await walletMember(o.orgId, o.token, 'viewer');
    expect(
      (await post(`/v1/orgs/${o.orgId}/checkout/quote`, order('5', { memo: 'x' }), viewer.token)).status,
    ).toBe(403);
  });

  test('budget per period counts built org orders', async () => {
    const o = await newOrg();
    await post(`/v1/orgs/${o.orgId}/policy`, { budgetUsd: '80', budgetPeriod: 'day' }, o.token);
    expect((await post(`/v1/orgs/${o.orgId}/checkout/quote`, order('50'), o.token)).status).toBe(201);
    const over = await post(`/v1/orgs/${o.orgId}/checkout/quote`, order('40'), o.token);
    expect(over.status).toBe(403);
    expect(over.body.error.message).toBe(
      'This would go over the day budget: 30.00 USD is left of 80.00 USD.',
    );
  });

  test('over the approval line: refused until n passkey approvals are in, then built once', async () => {
    const o = await newOrg();
    const a1 = await passkeyMember(o.orgId, o.token, 'approver');
    await clearLimits();
    const a2 = await passkeyMember(o.orgId, o.token, 'approver');
    await clearLimits();
    const buyer = await walletMember(o.orgId, o.token, 'buyer');
    await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 2, approvalAboveUsd: '100' }, o.token);
    // under the line: no approval needed
    expect((await post(`/v1/orgs/${o.orgId}/approvals`, order('100'), buyer.token)).body.decision).toBe(
      'allow',
    );
    const blocked = await post(`/v1/orgs/${o.orgId}/checkout/quote`, order('150'), buyer.token);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.message).toBe(
      'This order needs 2 approvals before it can be built. Ask for approval first.',
    );
    const ask = await post(`/v1/orgs/${o.orgId}/approvals`, order('150'), buyer.token);
    expect(ask.status).toBe(201);
    expect(ask.body).toMatchObject({ decision: 'needs_approval', threshold: 2, approvers: 3 });
    const id = ask.body.approvalRequestId as string;
    expect(ask.body.subjectHash).toBe(
      orderSubjectHash({
        orgId: o.orgId,
        productId: 'visa-us-virtual',
        amountMicros: 150_000_000n,
        recipientEmail: 'pat@example.com',
        buyer: BUYER,
        payWith: 'USDG',
      }),
    );
    const listed = async (token: string) =>
      (await get(`/v1/orgs/${o.orgId}/approvals`, token)).body.approvals;
    expect(await listed(a1.token)).toMatchObject([
      {
        approvalRequestId: id,
        kind: 'order',
        status: 'pending',
        approvals: 0,
        threshold: 2,
        totalMicros: expect.any(String),
      },
    ]);
    // another org sees none of it, and cannot read this org's list
    await clearLimits();
    const stranger = await newOrg();
    expect((await get(`/v1/orgs/${stranger.orgId}/approvals`, stranger.token)).body.approvals).toEqual([]);
    expect((await get(`/v1/orgs/${o.orgId}/approvals`, stranger.token)).status).toBe(403);
    // the buyer cannot approve
    expect(
      (
        await post(
          `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
          { signature: `0x${'11'.repeat(65)}` },
          buyer.token,
        )
      ).status,
    ).toBe(403);
    // one approval is not enough
    const opts1 = await post(`/v1/orgs/${o.orgId}/approvals/${id}/options`, {}, a1.token);
    expect(opts1.body.challenge).toBe(
      (await get(`/v1/orgs/${o.orgId}/approvals/${id}`, buyer.token)).body.challenge,
    );
    const first = await post(
      `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
      { assertion: a1.auth.assert(opts1.body.challenge) },
      a1.token,
    );
    expect(first.body).toMatchObject({ status: 'pending', approvals: 1, threshold: 2 });
    expect(
      (
        await post(
          `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
          { assertion: a1.auth.assert(opts1.body.challenge) },
          a1.token,
        )
      ).status,
    ).toBe(409);
    const half = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('150', { approvalRequestId: id }),
      buyer.token,
    );
    expect(half.body.error.message).toBe(
      'This order has 1 of 2 approvals. It cannot be built until all are in.',
    );
    // a passkey over some other challenge is refused
    const wrong = await post(
      `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
      { assertion: a2.auth.assert('c29tZS1vdGhlci1jaGFsbGVuZ2UtYnl0ZXM') },
      a2.token,
    );
    expect(wrong.status).toBe(400);
    const second = await post(
      `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
      { assertion: a2.auth.assert(opts1.body.challenge) },
      a2.token,
    );
    expect(second.body).toMatchObject({ status: 'approved', approvals: 2 });
    expect(await listed(buyer.token)).toMatchObject([{ status: 'approved', approvals: 2 }]);
    // the approval is for this exact order only
    const other = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('150', { approvalRequestId: id, recipientEmail: 'sam@example.com' }),
      buyer.token,
    );
    expect(other.body.error.message).toBe(
      'This order is not the one that was approved. Ask for approval of this order.',
    );
    const built = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('150', { approvalRequestId: id }),
      buyer.token,
    );
    expect(built.status).toBe(201);
    const status = await get(`/v1/orgs/${o.orgId}/approvals/${id}`, o.token);
    expect(status.body).toMatchObject({ status: 'used', orderId: built.body.orderId });
    expect(await listed(o.token)).toEqual([]);
    const twice = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('150', { approvalRequestId: id }),
      buyer.token,
    );
    expect(twice.body.error.message).toBe('That approval request is used. Ask again.');
  });

  test('a wallet approver signs the approval message; the requester cannot approve their own order', async () => {
    const o = await newOrg();
    const ap = await walletMember(o.orgId, o.token, 'approver');
    await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 1 }, o.token);
    const ask = await post(`/v1/orgs/${o.orgId}/approvals`, order('10'), o.token);
    const id = ask.body.approvalRequestId as string;
    const own = await post(`/v1/orgs/${o.orgId}/approvals/${id}/options`, {}, o.token);
    const self = await post(
      `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
      { assertion: o.auth.assert(own.body.challenge) },
      o.token,
    );
    expect(self.status).toBe(403);
    const msg = (await get(`/v1/orgs/${o.orgId}/approvals/${id}`, ap.token)).body.walletMessage as string;
    const badSig = await ap.account.signMessage({ message: `${msg}x` });
    expect(
      (await post(`/v1/orgs/${o.orgId}/approvals/${id}/approve`, { signature: badSig }, ap.token)).status,
    ).toBe(403);
    const ok = await post(
      `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
      { signature: await ap.account.signMessage({ message: msg }) },
      ap.token,
    );
    expect(ok.body).toMatchObject({ status: 'approved' });
    expect(
      (await post(`/v1/orgs/${o.orgId}/checkout/quote`, order('10', { approvalRequestId: id }), o.token))
        .status,
    ).toBe(201);
  });

  test('too few approvers for the threshold is refused in plain words', async () => {
    const o = await newOrg();
    await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 1 }, o.token);
    const r = await post(`/v1/orgs/${o.orgId}/approvals`, order('10'), o.token);
    expect(r.status).toBe(403);
    expect(r.body.error.message).toBe(
      'This order needs 1 approvals but the organization has only 0 approvers.',
    );
  });
});

describe('API keys', () => {
  test('shown once, stored as a hash, scoped, rate limited, revocable', async () => {
    const o = await newOrg();
    const created = await post(
      `/v1/orgs/${o.orgId}/api-keys`,
      { name: 'payroll', scopes: ['orders:read'], rateLimitPerMin: 3 },
      o.token,
    );
    expect(created.status).toBe(201);
    const key = created.body.key as string;
    expect(key).toMatch(/^kst_[A-Za-z0-9_-]{40}$/);
    expect(created.body.prefix).toBe(key.slice(0, 12));
    const [row] = await getDb().select().from(apiKeys).where(eq(apiKeys.id, created.body.keyId));
    expect(JSON.stringify(row)).not.toContain(key);
    const list = await get(`/v1/orgs/${o.orgId}/api-keys`, o.token);
    expect(JSON.stringify(list.body)).not.toContain(key);
    expect(list.body.keys[0].prefix).toBe(key.slice(0, 12));

    expect((await get(`/v1/orgs/${o.orgId}/orders`, key)).status).toBe(200);
    const [used] = await getDb().select().from(apiKeys).where(eq(apiKeys.id, created.body.keyId));
    expect(used?.lastUsedAt).not.toBeNull();
    // scope, other org, key management, a wrong key
    const write = await post(`/v1/orgs/${o.orgId}/checkout/quote`, order('5'), key);
    expect(write.body.error.message).toBe('This API key needs the orders:write scope for this.');
    expect(
      (await post(`/v1/orgs/${o.orgId}/api-keys`, { name: 'x', scopes: ['orders:read'] }, key)).status,
    ).toBe(403);
    const other = await newOrg('Other');
    expect((await get(`/v1/orgs/${other.orgId}/orders`, key)).status).toBe(403);
    expect(
      (await get(`/v1/orgs/${o.orgId}/orders`, `${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}`)).status,
    ).toBe(401);
    // rate limit: 3 a minute for this key
    await clearLimits();
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await get(`/v1/orgs/${o.orgId}/orders`, key)).status);
    expect(codes).toEqual([200, 200, 200, 429]);
    // revoke
    await clearLimits();
    const rev = await post(`/v1/orgs/${o.orgId}/api-keys/${created.body.keyId}/revoke`, {}, o.token);
    expect(rev.body.revokedAt).not.toBeNull();
    const after = await get(`/v1/orgs/${o.orgId}/orders`, key);
    expect(after.status).toBe(401);
    expect(after.body.error.message).toBe('This API key is not valid.');
  });

  test('a key with orders:write places an org order as its own api member', async () => {
    const o = await newOrg();
    const created = await post(
      `/v1/orgs/${o.orgId}/api-keys`,
      { name: 'bot', scopes: ['orders:write', 'orders:read'] },
      o.token,
    );
    const key = created.body.key as string;
    const r = await post(`/v1/orgs/${o.orgId}/checkout/quote`, order('20'), key);
    expect(r.status).toBe(201);
    const list = await get(`/v1/orgs/${o.orgId}/orders`, key);
    const members = await get(`/v1/orgs/${o.orgId}/members`, o.token);
    const apiMember = members.body.members.find((m: { role: string }) => m.role === 'api');
    expect(list.body.orders[0].memberId).toBe(apiMember.memberId);
  });
});

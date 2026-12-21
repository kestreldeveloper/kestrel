// Regression tests for the remaining access Lows of the fe39822 review: ACC-02 (an owner invite outlived the owner
// who made it, and the recovery answers did not list it) and ACC-03 (an owner could approve an order they proposed
// through their own API key). Each test failed on 696872a.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex } from 'viem';
import fixture from '../../../test/fixtures/relay-quote-usdg-bsc';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { closeRedis, getRedis } from '../../lib/redis';
import { softAuthenticator } from '../accounts/testkit';
import { authSettings } from '../auth/service';
import { type StepUpSigner, signOwnerAction } from '../auth/stepup.testkit';
import { depositoryAbi } from '../checkout/guard';
import { checkoutSettings } from '../checkout/service';
import { type RelayQuote, RelayQuoteResponse, relayDeps } from '../relay/client';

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

/** Redeems an invite code with a fresh passkey; returns the HTTP answer. */
async function redeem(code: string) {
  const att = softAuthenticator();
  const ro = await post('/v1/auth/passkey/register-options', {});
  return post('/v1/invites/accept', {
    code,
    credential: { kind: 'passkey', registration: att.register(ro.body.challenge) },
    bearer: true,
  });
}

describe('ACC-02: an owner invite does not outlive the owner who made it', () => {
  test('removing an owner withdraws the invites it made, lists them, and the code no longer works', async () => {
    const o = await newOrg();
    const o2 = await passkeyMember(o.orgId, o.token, 'owner');
    await clearLimits();
    const inv = await post(`/v1/orgs/${o.orgId}/members`, { role: 'owner', label: 'Finance' }, o2.token);
    expect(inv.status).toBe(201);
    await clearLimits();
    const rm = await post(`/v1/orgs/${o.orgId}/members/${o2.memberId}/remove`, {}, o.token);
    expect(rm.status).toBe(200);
    expect(rm.body.invitesRevoked).toEqual([inv.body.memberId]);
    const acc = await redeem(inv.body.inviteCode);
    expect(acc.status).toBe(404);
    const members = (await get(`/v1/orgs/${o.orgId}/members`, o.token)).body.members as {
      memberId: string;
    }[];
    expect(members.some((m) => m.memberId === inv.body.memberId)).toBe(false);
  });

  test('an owner demoted to approver loses its open invites; invites by other owners stay', async () => {
    const o = await newOrg();
    const o2 = await passkeyMember(o.orgId, o.token, 'owner');
    await clearLimits();
    const bad = await post(`/v1/orgs/${o.orgId}/members`, { role: 'owner' }, o2.token);
    const good = await post(`/v1/orgs/${o.orgId}/members`, { role: 'approver' }, o.token);
    await clearLimits();
    const demote = await post(
      `/v1/orgs/${o.orgId}/members/${o2.memberId}/role`,
      { role: 'approver' },
      o.token,
    );
    expect(demote.status).toBe(200);
    expect(demote.body.invitesRevoked).toEqual([bad.body.memberId]);
    expect((await redeem(bad.body.inviteCode)).status).toBe(404);
    await clearLimits();
    expect((await redeem(good.body.inviteCode)).status).toBe(200);
  });

  test('sign out everywhere lists the open invites its credentials confirmed', async () => {
    const o = await newOrg();
    const o2 = await passkeyMember(o.orgId, o.token, 'owner');
    await clearLimits();
    const inv = await post(`/v1/orgs/${o.orgId}/members`, { role: 'owner' }, o2.token);
    expect(inv.status).toBe(201);
    await clearLimits();
    const out = await post('/v1/auth/sessions/revoke-all', {}, o2.token);
    expect(out.status).toBe(200);
    expect(Object.keys(out.body.confirmedByYourCredentials).sort()).toEqual([
      'apiKeys',
      'invites',
      'notice',
      'webhooks',
    ]);
    expect(out.body.confirmedByYourCredentials.invites).toEqual([
      { orgId: o.orgId, memberId: inv.body.memberId, role: 'owner', label: '' },
    ]);
  });
});

describe('ACC-03: an owner cannot approve an order proposed through their own API key', () => {
  test('the key creator is refused; another approver approves', async () => {
    const o = await newOrg();
    const a1 = await passkeyMember(o.orgId, o.token, 'approver');
    await clearLimits();
    expect(
      (await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 1, approvalAboveUsd: '100' }, o.token))
        .status,
    ).toBe(200);
    const key = await post(
      `/v1/orgs/${o.orgId}/api-keys`,
      { name: 'erp', scopes: ['orders:write'] },
      o.token,
    );
    expect(key.status).toBe(201);
    const ask = await post(`/v1/orgs/${o.orgId}/approvals`, order('500'), key.body.key);
    expect(ask.body).toMatchObject({ decision: 'needs_approval', threshold: 1 });
    const id = ask.body.approvalRequestId as string;
    const opts = await post(`/v1/orgs/${o.orgId}/approvals/${id}/options`, {}, o.token);
    const self = await post(
      `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
      { assertion: o.auth.assert(opts.body.challenge) },
      o.token,
    );
    expect(self.status).toBe(403);
    expect((await get(`/v1/orgs/${o.orgId}/approvals/${id}`, o.token)).body.status).toBe('pending');
    const other = await post(
      `/v1/orgs/${o.orgId}/approvals/${id}/approve`,
      { assertion: a1.auth.assert(opts.body.challenge) },
      a1.token,
    );
    expect(other.body).toMatchObject({ status: 'approved', approvals: 1, threshold: 1 });
  });
});

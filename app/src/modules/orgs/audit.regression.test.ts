// Outside-audit regressions on 9cc5830 (approvals): ACC-01 (project audit) and L-1 (second audit). Each test is an
// audit PoC turned around to assert the SAFE outcome, so it FAILS on 9cc5830 and passes on the fix.
//   ACC-01: only approvals by members who are, now, owners or approvers count; the gate re-checks them and the
//           current policy's n when the order is built.
//   L-1:    an approval is spent only by the member who asked for it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import fixture from '../../../test/fixtures/relay-quote-usdg-bsc';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { orgOrders } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { softAuthenticator } from '../accounts/testkit';
import { authSettings, SIWE_STATEMENTS, type SiwePurpose } from '../auth/service';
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

const approve = async (
  orgId: string,
  id: string,
  who: { auth: ReturnType<typeof softAuthenticator>; token: string },
) => {
  const opts = await post(`/v1/orgs/${orgId}/approvals/${id}/options`, {}, who.token);
  return post(
    `/v1/orgs/${orgId}/approvals/${id}/approve`,
    { assertion: who.auth.assert(opts.body.challenge) },
    who.token,
  );
};

describe('ACC-01: approvals count only while their approvers still hold the role', () => {
  test('a removed approver no longer counts: one remaining approver cannot complete a 2-approval order', async () => {
    const o = await newOrg();
    const a1 = await passkeyMember(o.orgId, o.token, 'approver');
    await clearLimits();
    const a2 = await passkeyMember(o.orgId, o.token, 'approver');
    await clearLimits();
    const a3 = await passkeyMember(o.orgId, o.token, 'approver');
    await clearLimits();
    const buyer = await walletMember(o.orgId, o.token, 'buyer');
    await clearLimits();
    expect(
      (await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 2, approvalAboveUsd: '100' }, o.token))
        .status,
    ).toBe(200);
    const ask = await post(`/v1/orgs/${o.orgId}/approvals`, order('500'), buyer.token);
    expect(ask.body).toMatchObject({ decision: 'needs_approval', threshold: 2 });
    const id = ask.body.approvalRequestId as string;
    expect((await approve(o.orgId, id, a1)).body).toMatchObject({ status: 'pending', approvals: 1 });
    expect((await post(`/v1/orgs/${o.orgId}/members/${a1.memberId}/remove`, {}, o.token)).status).toBe(200);
    // a2's approval is the only live one: still pending, and the order is not built
    expect((await approve(o.orgId, id, a2)).body).toMatchObject({
      status: 'pending',
      approvals: 1,
      threshold: 2,
    });
    const refused = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('500', { approvalRequestId: id }),
      buyer.token,
    );
    expect(refused.status).toBe(403);
    expect(await getDb().select().from(orgOrders)).toHaveLength(0);
    // a second current approver completes it
    expect((await approve(o.orgId, id, a3)).body).toMatchObject({ status: 'approved', approvals: 2 });
    const built = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('500', { approvalRequestId: id }),
      buyer.token,
    );
    expect(built.status).toBe(201);
  });

  test('an approver removed AFTER the request was approved: the gate re-counts and refuses', async () => {
    const o = await newOrg();
    const a1 = await passkeyMember(o.orgId, o.token, 'approver');
    await clearLimits();
    const buyer = await walletMember(o.orgId, o.token, 'buyer');
    await clearLimits();
    await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 1, approvalAboveUsd: '100' }, o.token);
    const id = (await post(`/v1/orgs/${o.orgId}/approvals`, order('500'), buyer.token)).body
      .approvalRequestId;
    expect((await approve(o.orgId, id, a1)).body.status).toBe('approved');
    expect((await post(`/v1/orgs/${o.orgId}/members/${a1.memberId}/remove`, {}, o.token)).status).toBe(200);
    const r = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('500', { approvalRequestId: id }),
      buyer.token,
    );
    expect(r.status).toBe(403);
    expect(await getDb().select().from(orgOrders)).toHaveLength(0);
  });

  test('a demoted approver (now viewer) no longer counts, and a policy raised to 3 needs a new request', async () => {
    const o = await newOrg();
    const a1 = await passkeyMember(o.orgId, o.token, 'approver');
    await clearLimits();
    const buyer = await walletMember(o.orgId, o.token, 'buyer');
    await clearLimits();
    await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 1, approvalAboveUsd: '100' }, o.token);
    const id = (await post(`/v1/orgs/${o.orgId}/approvals`, order('500'), buyer.token)).body
      .approvalRequestId;
    expect((await approve(o.orgId, id, a1)).body.status).toBe('approved');
    expect(
      (await post(`/v1/orgs/${o.orgId}/members/${a1.memberId}/role`, { role: 'viewer' }, o.token)).status,
    ).toBe(200);
    await clearLimits();
    const others = [];
    for (let i = 0; i < 3; i++) {
      others.push(await passkeyMember(o.orgId, o.token, 'approver'));
      await clearLimits();
    }
    // the demotion alone already stops the old approval
    const afterDemotion = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('500', { approvalRequestId: id }),
      buyer.token,
    );
    expect(afterDemotion.status).toBe(403);
    // a current approver re-approves it at n=1; then the policy is raised to 3: the old request no longer builds
    expect((await approve(o.orgId, id, others[0] as never)).body.status).toBe('approved');
    expect(
      (await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 3, approvalAboveUsd: '100' }, o.token))
        .status,
    ).toBe(200);
    const stricter = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('500', { approvalRequestId: id }),
      buyer.token,
    );
    expect(stricter.status).toBe(403);
    expect(String(stricter.body.error?.message)).toContain('Ask for approval again');
    expect(await getDb().select().from(orgOrders)).toHaveLength(0);
  });
});

describe('L-1: an approval is spent only by the member who asked for it', () => {
  test('buyer B2 cannot build the order approved for buyer B1; B1 still can', async () => {
    const o = await newOrg();
    const ap = await passkeyMember(o.orgId, o.token, 'approver');
    await clearLimits();
    const b1 = await walletMember(o.orgId, o.token, 'buyer');
    const b2 = await walletMember(o.orgId, o.token, 'buyer');
    await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 1, approvalAboveUsd: '100' }, o.token);
    const ask = await post(`/v1/orgs/${o.orgId}/approvals`, order('150'), b1.token);
    expect(ask.status).toBe(201);
    const id = ask.body.approvalRequestId as string;
    expect((await approve(o.orgId, id, ap)).body).toMatchObject({ status: 'approved' });
    const stolen = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('150', { approvalRequestId: id }),
      b2.token,
    );
    expect(stolen.status).toBe(403);
    expect(await getDb().select().from(orgOrders)).toHaveLength(0);
    const mine = await post(
      `/v1/orgs/${o.orgId}/checkout/quote`,
      order('150', { approvalRequestId: id }),
      b1.token,
    );
    expect(mine.status).toBe(201);
    const [row] = await getDb().select().from(orgOrders);
    expect(row?.memberId).toBe(b1.memberId);
  });
});

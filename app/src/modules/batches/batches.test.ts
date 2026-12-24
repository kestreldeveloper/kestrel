import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  type Log,
} from 'viem';
import fixture from '../../../test/fixtures/relay-quote-usdg-bsc';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { batches, batchRows, builtOps, cards, orders, orgMembers, paymentClaims } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { decodeBulkBatch } from '../../shared/decode';
import { softAuthenticator } from '../accounts/testkit';
import { authSettings } from '../auth/service';
import { type StepUpSigner, signOwnerAction } from '../auth/stepup.testkit';
import { depositoryEventsAbi } from '../checkout/contract';
import { depositoryAbi } from '../checkout/guard';
import { checkoutSettings, relayCap } from '../checkout/service';
import { advanceOrder, orderDeps } from '../orders/advance';
import type { ReceiptView } from '../orders/landed';
import { transition, updateCardStatus } from '../orders/repository';
import { closeOrdersQueue } from '../orders/worker';
import { getProvider, ProviderError } from '../provider';
import { mockControl, mockProvider, twoStepMockProvider } from '../provider/mock';
import { type RelayQuote, RelayQuoteResponse, relayDeps } from '../relay/client';
import { webhookKeySettings } from '../webhooks/crypto';
import { type EmitJob, webhookDeps } from '../webhooks/events';
import { ssrfDeps } from '../webhooks/ssrf';
import { batchKeySettings } from './crypto';
import { rollupBatch } from './rollup';
import { forgetUnpaidEmails, UNPAID_EMAIL_DAYS } from './service';

const ORIGIN = 'http://localhost:3000';
const USDG = config.USDG_ADDRESS.toLowerCase();
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const FEE_SAFE = '0x3333333333333333333333333333333333333333';
const BUYER = '0x1111111111111111111111111111111111111111';

/** The live Relay quote rebuilt for another buyer, recipient and amount, with its own request id. */
function quoteFor(p: { buyer: string; recipient: string; outUnits: bigint; amountIn: bigint }): RelayQuote {
  // biome-ignore lint/suspicious/noExplicitAny: fixture surgery
  const q = RelayQuoteResponse.parse(structuredClone(fixture)) as RelayQuote & { protocol: { v2: any } };
  const v2 = q.protocol.v2;
  const rid = `0x${randomBytes(32).toString('hex')}`;
  v2.orderId = rid;
  // a real quote names one request id everywhere: top level, each step and each step's status check (r1b-money-04)
  // biome-ignore lint/suspicious/noExplicitAny: fixture surgery
  (q as any).requestId = rid;
  for (const s of q.steps) {
    s.requestId = rid;
    for (const it of s.items) {
      const check = (it as { check?: { endpoint: string } }).check;
      if (check) check.endpoint = `/intents/status?requestId=${rid}`;
    }
  }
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
    args: [p.buyer as Hex, USDG as Hex, p.amountIn, rid as Hex],
  });
  return q;
}

const app = createApp();
// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely in tests
type Body = Record<string, any>;
type Res = { status: number; body: Body; text: string; headers: Headers };
async function call(method: string, path: string, body?: unknown, token?: string, type = 'application/json') {
  const headers: Record<string, string> = { 'content-type': type };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: Body = {};
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: r.status, body: parsed, text, headers: r.headers } as Res;
}
/** The passkey behind each owner session: owner actions carry a step-up (r2-ops-01). */
const signers = new Map<string, StepUpSigner>();
const post = async (path: string, body: unknown = {}, token?: string) =>
  call(
    'POST',
    path,
    await signOwnerAction(app, path, body, token, token ? signers.get(token) : undefined),
    token,
  );
const get = (path: string, token?: string) => call('GET', path, undefined, token);

async function newOrg() {
  const auth = softAuthenticator();
  const opts = await post('/v1/auth/passkey/register-options', { label: 'owner' });
  const res = await post('/v1/orgs', {
    name: 'Acme',
    credential: { kind: 'passkey', registration: auth.register(opts.body.challenge) },
    bearer: true,
  });
  expect(res.status).toBe(201);
  signers.set(res.body.session.token, { auth });
  return { orgId: res.body.org.orgId as string, token: res.body.session.token as string };
}

async function passkeyMember(orgId: string, ownerToken: string, role: string) {
  const inv = await post(`/v1/orgs/${orgId}/members`, { role, label: role }, ownerToken);
  const auth = softAuthenticator();
  const opts = await post('/v1/auth/passkey/register-options', {});
  const acc = await post('/v1/invites/accept', {
    code: inv.body.inviteCode,
    credential: { kind: 'passkey', registration: auth.register(opts.body.challenge) },
    bearer: true,
  });
  expect(acc.status).toBe(200);
  return { auth, token: acc.body.session.token as string };
}

const CSV = [
  'product,amount,recipient_email,memo,cost_center,region',
  'visa-us-virtual,25,ana@example.com,"=HYPERLINK(""http://x"")",ops,US',
  'mastercard-global-virtual,40.50,ben@example.com,,ops,',
  'visa-us-virtual,60,cy@example.com,,,',
].join('\r\n');

function log(address: string, topics: Hex[], data: Hex): Log<bigint, number, false> {
  return {
    address: address as Hex,
    topics: topics as [Hex, ...Hex[]],
    data,
    blockHash: `0x${'b'.repeat(64)}`,
    blockNumber: 10n,
    logIndex: 0,
    transactionHash: `0x${'c'.repeat(64)}`,
    transactionIndex: 0,
    removed: false,
  };
}
const transferLog = (from: string, to: string, value: bigint) =>
  log(
    USDG,
    encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: from as Hex, to: to as Hex },
    }) as Hex[],
    encodeAbiParameters([{ type: 'uint256' }], [value]),
  );
const depositLog = (depositId: Hex, amount: bigint) =>
  log(
    DEPOSITORY,
    encodeEventTopics({ abi: depositoryEventsAbi, eventName: 'RelayErc20Deposit' }) as Hex[],
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
      [BUYER, USDG as Hex, amount, depositId],
    ),
  );

const receipts = new Map<string, ReceiptView>();
const jobs: EmitJob[] = [];
const original = { ...orderDeps };
const realFetch = relayDeps.fetch;
const realSafe = checkoutSettings.feeSafe;
const realKey = batchKeySettings.key;
const realOrigins = authSettings.origins;
const realRp = authSettings.rpId;
const realEnqueue = webhookDeps.enqueue;
const realLookup = ssrfDeps.lookup;
const realHookKey = webhookKeySettings.key;

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE approvals, approval_requests, api_keys, auth_sessions, batch_rows, batches, webhook_deliveries,
        webhook_endpoints, org_orders, member_credentials, org_policies, org_members, orgs, audit_log, refunds,
        payment_claims, payment_hints, receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
  );
  const redis = getRedis();
  const keys = [
    ...(await redis.keys('rl:*')),
    ...(await redis.keys('fraud:vel:*')),
    ...(await redis.keys('orgs:*')),
    ...(await redis.keys('provider:*')),
    ...(await redis.keys('idem:*')),
  ];
  if (keys.length) await redis.del(...keys);
  receipts.clear();
  jobs.length = 0;
  authSettings.origins = () => [ORIGIN];
  authSettings.rpId = () => 'localhost';
  checkoutSettings.feeSafe = () => FEE_SAFE;
  batchKeySettings.key = () => 'cd'.repeat(32);
  webhookKeySettings.key = () => 'ab'.repeat(32);
  ssrfDeps.lookup = async () => [{ address: '93.184.215.14', family: 4 as const }];
  webhookDeps.enqueue = async (_name, data) => {
    jobs.push(data as EmitJob);
  };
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
  orderDeps.receipts = () => ({
    getTransactionReceipt: async ({ hash }) => {
      const r = receipts.get(hash);
      if (!r) throw new Error('TransactionReceiptNotFoundError');
      // chain-shaped: each log carries its own transaction hash and position
      return { ...r, logs: r.logs.map((l, i) => ({ ...l, transactionHash: hash as Hex, logIndex: i })) };
    },
    getTransaction: async () => {
      throw new Error('TransactionNotFoundError');
    },
  });
  orderDeps.logs = () => ({ getBlockNumber: async () => 100n, getLogs: async () => [] });
  orderDeps.relayStatus = async () => 'success';
  orderDeps.alert = async () => false;
});
afterEach(() => {
  Object.assign(orderDeps, original);
  relayDeps.fetch = realFetch;
  checkoutSettings.feeSafe = realSafe;
  batchKeySettings.key = realKey;
  authSettings.origins = realOrigins;
  authSettings.rpId = realRp;
  webhookDeps.enqueue = realEnqueue;
  ssrfDeps.lookup = realLookup;
  webhookKeySettings.key = realHookKey;
});
afterAll(async () => {
  await closeOrdersQueue();
  await closeRedis();
  await closeDb();
});

const upload = (orgId: string, csv: string, token: string) =>
  call('POST', `/v1/orgs/${orgId}/batches`, csv, token, 'text/csv');

describe('bulk batches', () => {
  test('audit Info (batch spend): an approver removed while the rows are built no longer carries the batch', async () => {
    const o = await newOrg();
    const ap = await passkeyMember(o.orgId, o.token, 'approver');
    await getRedis().del(...(await getRedis().keys('rl:*')));
    await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 1 }, o.token);
    const up = await upload(o.orgId, CSV, o.token);
    const batchId = up.body.batch.batchId as string;
    const ask = await post(`/v1/orgs/${o.orgId}/batches/${batchId}/approval`, {}, o.token);
    const rid = ask.body.approvalRequestId as string;
    const opts = await post(`/v1/orgs/${o.orgId}/approvals/${rid}/options`, {}, ap.token);
    const yes = await post(
      `/v1/orgs/${o.orgId}/approvals/${rid}/approve`,
      { assertion: ap.auth.assert(opts.body.challenge) },
      ap.token,
    );
    expect(yes.body).toMatchObject({ status: 'approved' });
    // the only approver is removed after the gate checked the approval, while the Provider and Relay calls run
    const quote = relayDeps.fetch;
    let removed = false;
    relayDeps.fetch = async (url, init) => {
      if (!removed) {
        removed = true;
        await getDb()
          .update(orgMembers)
          .set({ removedAt: new Date() })
          .where(and(eq(orgMembers.orgId, o.orgId), eq(orgMembers.role, 'approver')));
      }
      return quote(url, init);
    };
    const pay = await post(
      `/v1/orgs/${o.orgId}/batches/${batchId}/pay`,
      { buyer: BUYER, atomic: true },
      o.token,
    );
    expect(removed).toBe(true);
    expect(pay.status).toBe(409);
    expect(pay.body.error.message).toContain('The approval for this batch is no longer valid');
    // nothing was spent and no order row was kept
    expect((await get(`/v1/orgs/${o.orgId}/approvals/${rid}`, o.token)).body.status).not.toBe('used');
    expect(await getDb().select().from(orders)).toHaveLength(0);
  });

  test('upload -> approval -> one atomic payment -> every row delivered -> batch.completed once', async () => {
    const o = await newOrg();
    const ap = await passkeyMember(o.orgId, o.token, 'approver');
    await getRedis().del(...(await getRedis().keys('rl:*')));
    await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 1 }, o.token);
    const hook = await post(
      `/v1/orgs/${o.orgId}/webhooks`,
      { url: 'https://hooks.example.com/k', events: ['batch.completed'] },
      o.token,
    );
    expect(hook.status).toBe(201);

    const up = await upload(o.orgId, CSV, o.token);
    expect(up.status).toBe(201);
    expect(up.body.report).toEqual([
      { row: 1, ok: true, reason: null },
      { row: 2, ok: true, reason: null },
      { row: 3, ok: true, reason: null },
    ]);
    const batchId = up.body.batch.batchId as string;
    expect(up.body.batch).toMatchObject({ status: 'building', rows: 3, ok: 3, totalUsd: '125.50' });
    // emails are stored encrypted, never in clear
    const stored = await getDb().select().from(batchRows).where(eq(batchRows.batchId, batchId));
    expect(stored.every((r) => r.emailEnc?.startsWith('v1.') && !r.emailEnc.includes('example.com'))).toBe(
      true,
    );

    // paying before approval is refused
    const early = await post(
      `/v1/orgs/${o.orgId}/batches/${batchId}/pay`,
      { buyer: BUYER, atomic: true },
      o.token,
    );
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe('Ask for approval of this batch first.');

    const ask = await post(`/v1/orgs/${o.orgId}/batches/${batchId}/approval`, {}, o.token);
    expect(ask.status).toBe(202);
    expect(ask.body).toMatchObject({ decision: 'needs_approval', threshold: 1 });
    const rid = ask.body.approvalRequestId as string;
    const pending = await post(
      `/v1/orgs/${o.orgId}/batches/${batchId}/pay`,
      { buyer: BUYER, atomic: true },
      o.token,
    );
    expect(pending.body.error.message).toBe('This batch is waiting for approvers (1 needed).');
    const opts = await post(`/v1/orgs/${o.orgId}/approvals/${rid}/options`, {}, ap.token);
    const yes = await post(
      `/v1/orgs/${o.orgId}/approvals/${rid}/approve`,
      { assertion: ap.auth.assert(opts.body.challenge) },
      ap.token,
    );
    expect(yes.body).toMatchObject({ status: 'approved' });

    // a wallet that cannot batch calls cannot pay several rows
    const single = await post(
      `/v1/orgs/${o.orgId}/batches/${batchId}/pay`,
      { buyer: BUYER, atomic: false },
      o.token,
    );
    expect(single.status).toBe(400);
    expect(single.body.error.message).toContain('cannot send several calls as one batch');

    const pay = await post(
      `/v1/orgs/${o.orgId}/batches/${batchId}/pay`,
      { buyer: BUYER, atomic: true },
      o.token,
    );
    expect(pay.status).toBe(200);
    const p = pay.body;
    // one approve (one depository), three deposits, one fee
    expect(p.calls).toHaveLength(5);
    const rows = p.rows as { depositId: Hex; amountIn: string; kestrelFeeMicros: string; orderId: string }[];
    const fee = rows.reduce((s, r) => s + BigInt(r.kestrelFeeMicros), 0n);
    expect(BigInt(p.fee)).toBe(fee);
    const decoded = decodeBulkBatch(
      p.calls.map((c: Body) => ({ to: c.to, data: c.data, value: BigInt(c.value) })),
      { buyer: BUYER, usdg: USDG, depositories: config.RELAY_ALLOWED_TARGETS, feeSafe: FEE_SAFE },
      BigInt(p.total),
      { rows: rows.map((r) => ({ depositId: r.depositId, amount: BigInt(r.amountIn) })), fee },
    );
    expect(decoded.lines).toHaveLength(5);
    const approveArgs = decodeFunctionData({ abi: erc20Abi, data: p.calls[0].data });
    expect(approveArgs.args?.[1]).toBe(rows.reduce((s, r) => s + BigInt(r.amountIn), 0n));
    // the approval is spent; a second payment is refused
    expect((await get(`/v1/orgs/${o.orgId}/approvals/${rid}`, o.token)).body.status).toBe('used');
    const again = await post(
      `/v1/orgs/${o.orgId}/batches/${batchId}/pay`,
      { buyer: BUYER, atomic: true },
      o.token,
    );
    expect(again.status).toBe(409);
    // each row is an order of the batch; the emails are gone from the rows
    const os = await getDb().select().from(orders).where(eq(orders.batchId, batchId));
    expect(os).toHaveLength(3);
    expect(os.every((x) => x.kind === 'batch' && x.orgId === o.orgId && x.status === 'built')).toBe(true);
    // each card has its order page, by the order id its row names; it is paid with the batch, never from there
    const listed = (await get(`/v1/orgs/${o.orgId}/batches/${batchId}`, o.token)).body.rows as Body[];
    expect(listed.map((r) => r.orderId)).toEqual(rows.map((r) => r.orderId));
    const one = await get(`/v1/checkout/${rows[0]?.orderId}`);
    expect(one).toMatchObject({ status: 200, body: { quoteExpired: true, calls: [], status: 'built' } });
    for (const secret of [batchId, o.orgId, 'ana@', 'HYPERLINK']) expect(one.text).not.toContain(secret);
    const after = await getDb().select().from(batchRows).where(eq(batchRows.batchId, batchId));
    expect(after.every((r) => r.emailEnc === null && r.status === 'invoiced')).toBe(true);

    // the batch transaction lands: every deposit by id, one fee transfer
    const tx = `0x${'a'.repeat(64)}`;
    const logs = rows.flatMap((r) => [
      transferLog(BUYER, DEPOSITORY, BigInt(r.amountIn)),
      depositLog(r.depositId, BigInt(r.amountIn)),
    ]);
    receipts.set(tx, {
      status: 'success',
      blockNumber: 10n,
      logs: [...logs, transferLog(BUYER, FEE_SAFE, fee)],
    });
    const sub = await post(`/v1/orgs/${o.orgId}/batches/${batchId}/submitted`, { txHash: tx }, o.token);
    expect(sub.body).toMatchObject({ duplicate: false });
    expect(
      (await post(`/v1/orgs/${o.orgId}/batches/${batchId}/submitted`, { txHash: tx }, o.token)).body,
    ).toMatchObject({
      duplicate: true,
    });
    for (const r of rows) expect(await advanceOrder(r.orderId)).toBe('bridged');
    // one claim per deposit log (each row its own) and one batch fee claim: no log credited twice
    const claims = await getDb().select().from(paymentClaims).where(eq(paymentClaims.chainId, 4663));
    expect(
      claims
        .filter((c) => c.kind === 'deposit')
        .map((c) => c.orderId)
        .sort(),
    ).toEqual(rows.map((r) => r.orderId).sort());
    expect(claims.filter((c) => c.kind === 'fee')).toMatchObject([{ batchId, orderId: null, amount: fee }]);
    expect(new Set(claims.map((c) => `${c.txHash}:${c.logIndex}`)).size).toBe(claims.length);
    const ops = await getDb().select().from(builtOps);
    expect(ops.every((x) => x.payPath === 'batch')).toBe(true);
    for (const r of rows) {
      const [ord] = await getDb().select().from(orders).where(eq(orders.id, r.orderId));
      await mockControl.markPaid(ord?.providerInvoiceId as string);
      expect(await advanceOrder(r.orderId)).toBe('fulfilled');
    }
    expect((await get(`/v1/orgs/${o.orgId}/batches/${batchId}`, o.token)).body.batch.status).toBe(
      'delivering',
    );
    const cs = await getDb().select().from(cards);
    await updateCardStatus(cs[0]?.providerCardId as string, 'delivered', '4821');
    await updateCardStatus(cs[1]?.providerCardId as string, 'delivered', '1234');
    expect(jobs.filter((j) => j.type === 'batch.completed')).toHaveLength(0);
    await updateCardStatus(cs[2]?.providerCardId as string, 'failed', null);
    const done = await get(`/v1/orgs/${o.orgId}/batches/${batchId}`, o.token);
    expect(done.body.batch).toMatchObject({ status: 'partial', ok: 2, failed: 1 });
    expect(done.body.batch.completedAt).not.toBeNull();
    // emitted once, however often the roll-up runs
    await rollupBatch(batchId);
    await rollupBatch(batchId);
    const emitted = jobs.filter((j) => j.type === 'batch.completed');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ batchId, status: 'partial', ok: 2, failed: 1 });

    // the report: last4 only, injection-guarded cells
    const rep = await get(`/v1/orgs/${o.orgId}/batches/${batchId}/report.csv`, o.token);
    expect(rep.status).toBe(200);
    expect(rep.headers.get('content-type')).toContain('text/csv');
    expect(rep.text).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(rep.text).not.toContain('example.com');
    expect(rep.text.split('\r\n')[0]).toBe(
      'row,product,amount_usd,status,reason,last4,support_id,memo,cost_center',
    );
    expect(rep.text).toMatch(/,delivered,,4821,/);
    expect((await get(`/v1/orgs/${o.orgId}/batches`, o.token)).body.batches).toHaveLength(1);
  });

  describe('two-step Provider: the batch pays the issue invoice only', () => {
    const single = { ...mockProvider };
    const ONE = ['product,amount,recipient_email', 'visa-us-virtual,60,ana@example.com'].join('\r\n');
    beforeEach(() => {
      expect(getProvider()).toBe(mockProvider);
      Object.assign(mockProvider, twoStepMockProvider);
    });
    afterEach(() => {
      for (const k of ['faceValue', 'topupInvoice', 'topupState', 'holdIssues'] as const)
        delete mockProvider[k];
      Object.assign(mockProvider, single);
    });
    /** Relay asks `overMicros` above what the invoice receives. */
    const relayAsks = (overMicros: bigint) => {
      relayDeps.fetch = async (_url, init) => {
        const b = JSON.parse(String(init?.body));
        const out = BigInt(b.amount);
        const amountIn = out / 10n ** 12n + overMicros;
        return new Response(
          JSON.stringify(quoteFor({ buyer: b.user, recipient: b.recipient, outUnits: out, amountIn })),
          { status: 200 },
        );
      };
    };
    const payOne = async () => {
      const o = await newOrg();
      const up = await upload(o.orgId, ONE, o.token);
      const batchId = up.body.batch.batchId as string;
      await post(`/v1/orgs/${o.orgId}/batches/${batchId}/approval`, {}, o.token);
      const pay = await post(
        `/v1/orgs/${o.orgId}/batches/${batchId}/pay`,
        { buyer: BUYER, atomic: true },
        o.token,
      );
      return { ...o, batchId, pay };
    };

    test('a Relay quote far above the issue invoice is refused, though it is below issue plus top-up', async () => {
      relayAsks(20_000_000n); // 30 USD to pay a 10 USD invoice; the card with its top-up costs about 71.60
      const { pay } = await payOne();
      expect(pay.status).toBe(502);
      expect(pay.body.error.message).toContain('did not pass our checks');
      expect(await getDb().select().from(orders)).toHaveLength(0);
    });

    test('the fees and the cap on record come from the issue invoice, and the total adds up', async () => {
      relayAsks(40_000n);
      const { pay, orgId, batchId, token } = await payOne();
      expect(pay.status).toBe(200);
      const [o] = await getDb().select().from(orders);
      if (!o) throw new Error('no order');
      expect(o).toMatchObject({
        topupRequired: true,
        amountMicros: 60_000_000n,
        amountIn: 10_040_000n,
        providerFeeMicros: 10_000_000n,
        relayFeeMicros: 40_000n,
        maxTotalMicros: relayCap(10_000_000n) + o.kestrelFeeMicros,
      });
      // what left the wallet is the invoice, Relay's fee and the Kestrel fee, in the answer and in the stored copy
      expect(BigInt(pay.body.total)).toBe(o.providerFeeMicros + o.relayFeeMicros + o.kestrelFeeMicros);
      expect(pay.body.rows[0].providerFeeMicros).toBe('10000000');
      const again = await get(`/v1/orgs/${orgId}/batches/${batchId}`, token);
      expect(again.text).toContain('"providerFeeMicros":"10000000"');
    });

    test("not enough of the Provider's cards left today: refused whole, before any invoice", async () => {
      relayAsks(40_000n);
      let invoices = 0;
      const create = twoStepMockProvider.createInvoice;
      Object.assign(mockProvider, {
        holdIssues: async () => {
          throw new ProviderError('not_sent', 'rate', 'DAILY_CARD_LIMIT');
        },
        createInvoice: async (r: Parameters<typeof create>[0]) => {
          invoices++;
          return create(r);
        },
      });
      const { pay } = await payOne();
      expect(pay.status).toBe(503);
      expect(pay.body.error).toMatchObject({ code: 'NO_CAPACITY' });
      expect(pay.body.error.message).toContain('sold out for today');
      expect(invoices).toBe(0);
    });

    test('an issue invoice above the quoted issue fee is refused', async () => {
      relayAsks(40_000n);
      const create = twoStepMockProvider.createInvoice;
      mockProvider.createInvoice = async (r) => ({
        ...(await create(r)),
        payAmount: 11_000_001n * 10n ** 12n,
      });
      const { pay } = await payOne();
      expect(pay.status).toBe(400);
      expect(pay.body.error.message).toContain('refused a card');
      expect(await getDb().select().from(orders)).toHaveLength(0);
    });
  });

  test('invalid rows keep the batch building; the same rows again refresh it; a paid batch cannot be re-uploaded', async () => {
    const o = await newOrg();
    const bad = await upload(o.orgId, `${CSV}\r\nnope,10,x@example.com,,,`, o.token);
    expect(bad.status).toBe(201);
    expect(bad.body.report[3]).toEqual({ row: 4, ok: false, reason: 'There is no card product "nope".' });
    const id = bad.body.batch.batchId;
    const ask = await post(`/v1/orgs/${o.orgId}/batches/${id}/approval`, {}, o.token);
    expect(ask.status).toBe(409);
    expect(ask.body.error.message).toBe('1 row is not valid. Fix it and upload the file again.');
    const again = await upload(o.orgId, `${CSV}\r\nnope,10,x@example.com,,,`, o.token);
    expect(again.body.batch.batchId).toBe(id);
    // JSON rows with the same content are the same batch
    const good = await post(
      `/v1/orgs/${o.orgId}/batches`,
      {
        rows: [
          {
            product: 'visa-us-virtual',
            amount: 25,
            recipient_email: 'ana@example.com',
            memo: '=HYPERLINK("http://x")',
            cost_center: 'ops',
            region: 'US',
          },
          {
            product: 'mastercard-global-virtual',
            amount: '40.50',
            recipient_email: 'ben@example.com',
            cost_center: 'ops',
          },
          { product: 'visa-us-virtual', amount: '60', recipient_email: 'cy@example.com' },
        ],
      },
      o.token,
    );
    expect(good.status).toBe(201);
    const allow = await post(`/v1/orgs/${o.orgId}/batches/${good.body.batch.batchId}/approval`, {}, o.token);
    expect(allow.body.decision).toBe('allow');
    const dup = await upload(o.orgId, CSV, o.token);
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toContain('already uploaded as batch');
    // what to do about it: the same content is always the same batch, any change makes a new file
    expect(dup.body.error.message).toContain('can no longer be paid, change any memo in the file');
    // an unknown batch is the route's own 404
    const missing = await get(`/v1/orgs/${o.orgId}/batches/bat_${'0'.repeat(32)}`, o.token);
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe('Batch not found.');
  });

  test('a payment found after every row expired opens the batch again, and the file is not to be ordered twice', async () => {
    const o = await newOrg();
    await post(`/v1/orgs/${o.orgId}/policy`, { approvalThreshold: 0 }, o.token);
    await post(
      `/v1/orgs/${o.orgId}/webhooks`,
      { url: 'https://hooks.example.com/k', events: ['batch.completed'] },
      o.token,
    );
    const batchId = (await upload(o.orgId, CSV, o.token)).body.batch.batchId as string;
    const at = `/v1/orgs/${o.orgId}/batches/${batchId}`;
    expect((await post(`${at}/approval`, {}, o.token)).body.decision).toBe('allow');
    const pay = await post(`${at}/pay`, { buyer: BUYER, atomic: true }, o.token);
    expect(pay.status).toBe(200);
    const ids = (pay.body.rows as { orderId: string }[]).map((r) => r.orderId);
    const state = async () => (await get(at, o.token)).body.batch;
    const events = () => jobs.filter((j) => j.type === 'batch.completed');
    for (const id of ids) await transition(id, 'built', 'expired', { actor: 'worker' });
    const over = await state();
    expect(over).toMatchObject({ status: 'failed', ok: 0, failed: 3 });
    expect(events()).toHaveLength(1);
    expect((await upload(o.orgId, CSV, o.token)).body.error.message).toContain('change any memo');

    for (const id of ids)
      await transition(id, 'expired', 'review', { actor: 'worker', proof: { latePayment: true } });
    expect(await state()).toMatchObject({ status: 'delivering', failed: 0, completedAt: over.completedAt });
    const dup = await upload(o.orgId, CSV, o.token);
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toContain('A payment for it was received');
    expect(dup.body.error.message).not.toContain('change any memo');

    // refunded: final again, and the event is not sent a second time
    await getDb().update(orders).set({ status: 'refunded' }).where(eq(orders.batchId, batchId));
    await rollupBatch(batchId);
    expect(await state()).toMatchObject({ status: 'failed', failed: 3, completedAt: over.completedAt });
    expect(events()).toHaveLength(1);
  });

  test('the emails of an upload nobody paid are deleted after 30 days; the same file can then be uploaded again', async () => {
    expect(UNPAID_EMAIL_DAYS).toBe(30);
    const age = (id: string, days: number) =>
      getDb()
        .update(batchRows)
        .set({ createdAt: new Date(Date.now() - days * 86_400_000) })
        .where(eq(batchRows.batchId, id));
    const emails = async (id: string) =>
      (await getDb().select().from(batchRows).where(eq(batchRows.batchId, id))).filter((r) => r.emailEnc)
        .length;
    const make = async () => {
      const o = await newOrg();
      const up = await upload(o.orgId, CSV, o.token);
      expect(up.status).toBe(201);
      return { ...o, id: up.body.batch.batchId as string };
    };
    const [old, young, bought] = [await make(), await make(), await make()];
    expect(
      (await post(`/v1/orgs/${old.orgId}/batches/${old.id}/approval`, {}, old.token)).body.decision,
    ).toBe('allow');
    await age(old.id, 31);
    await age(young.id, 29);
    // a payment was built for this one: it is an order now, not an abandoned upload
    await age(bought.id, 31);
    await getDb()
      .update(batches)
      .set({ payHash: `0x${'ab'.repeat(32)}` })
      .where(eq(batches.id, bought.id));

    expect(await forgetUnpaidEmails()).toBe(1);
    expect(await emails(old.id)).toBe(0);
    expect(await emails(young.id)).toBe(3);
    expect(await emails(bought.id)).toBe(3);
    expect(await forgetUnpaidEmails()).toBe(0);

    const late = await post(`/v1/orgs/${old.orgId}/batches/${old.id}/approval`, {}, old.token);
    expect(late.status).toBe(409);
    expect(late.body.error.message).toBe(
      'This upload was not paid within 30 days, so its email addresses were deleted. Upload the file again.',
    );
    const again = await upload(old.orgId, CSV, old.token);
    expect(again.status).toBe(201);
    expect(again.body.batch.batchId).toBe(old.id);
    expect(await emails(old.id)).toBe(3);
    expect(await forgetUnpaidEmails()).toBe(0);
    expect(
      (await post(`/v1/orgs/${old.orgId}/batches/${old.id}/approval`, {}, old.token)).body.decision,
    ).toBe('allow');
  });

  test('API keys need batches:write to upload; any key of the org reads; others are refused', async () => {
    const o = await newOrg();
    const ro = await post(`/v1/orgs/${o.orgId}/api-keys`, { name: 'ro', scopes: ['ledger:read'] }, o.token);
    const rw = await post(`/v1/orgs/${o.orgId}/api-keys`, { name: 'rw', scopes: ['batches:write'] }, o.token);
    expect(rw.status).toBe(201);
    const roKey = ro.body.key as string;
    const rwKey = rw.body.key as string;
    const no = await upload(o.orgId, CSV, roKey);
    expect(no.status).toBe(403);
    expect(no.body.error.message).toBe('This API key needs the batches:write scope for this.');
    const yes = await upload(o.orgId, CSV, rwKey);
    expect(yes.status).toBe(201);
    expect((await get(`/v1/orgs/${o.orgId}/batches`, roKey)).status).toBe(200);
    const viewer = await passkeyMember(o.orgId, o.token, 'viewer');
    expect((await upload(o.orgId, CSV, viewer.token)).status).toBe(403);
    expect((await call('POST', `/v1/orgs/${o.orgId}/batches`, CSV, undefined, 'text/csv')).status).toBe(401);
    const other = await newOrg();
    expect((await get(`/v1/orgs/${o.orgId}/batches`, other.token)).status).toBe(403);
  });

  test('uploads are refused when no email key is set, and above 256 KB', async () => {
    const o = await newOrg();
    batchKeySettings.key = () => '';
    expect((await upload(o.orgId, CSV, o.token)).status).toBe(503);
    batchKeySettings.key = () => 'cd'.repeat(32);
    const big = await upload(o.orgId, `${CSV}\r\n${'x'.repeat(300 * 1024)}`, o.token);
    expect(big.status).toBe(400);
    expect(big.body.error.message).toContain('larger than 256 KB');
  });
});

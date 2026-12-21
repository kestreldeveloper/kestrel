// biome-ignore-all lint/suspicious/noExplicitAny: these regressions also run against the tree before the redesign,
// where the new exports do not exist yet; they are looked up dynamically so each test fails on its own there.
//
// Payment attribution regressions (security review r1b-money-01..08 and the skeptic's extra tests), ported from
// docs/reports/r1b/poc-money. The PoCs asserted the bad outcome; these assert the fixed one, on chain-shaped
// receipts (every log carries its own tx hash and log index; deposits emit RelayErc20Deposit with the order's id).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex, keccak256, pad, parseAbi, toHex } from 'viem';
import fixture from '../../../test/fixtures/relay-quote-usdg-bsc';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { ledgerEntries } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import {
  type Allowed,
  type Call,
  checkoutPayAbi,
  DecodeRefused,
  decodeCheckoutBatch,
  PERMIT_TYPES,
} from '../../shared/decode';
import { assertQuoteIsSafe, QuoteRefused } from '../checkout/guard';
import { batchHash, type CheckoutOrder } from '../checkout/service';
import { BSC_USDT, mockControl, mockProvider } from '../provider/mock';
import { type RelayQuote, RelayQuoteResponse } from '../relay/client';
import { reconcileDeps, runReconcile } from '../settlement/reconcile';
import { advanceOrder as advanceOnce, orderDeps, orderSettings } from './advance';
import * as owner from './owner';
import * as refund from './refund';
import * as repo from './repository';
import { postLedger } from './repository';
import { FakeChain, logs } from './testchain';
import { closeOrdersQueue } from './worker';

const USDG = config.USDG_ADDRESS.toLowerCase() as `0x${string}`;
const DEPOSITORY = config.RELAY_ALLOWED_TARGETS[0] as `0x${string}`;
const FEE_SAFE = '0x00000000000000000000000000000000000fee05' as const;
const BUYER = '0x1111111111111111111111111111111111111111' as const;
const STRANGER = '0x9999999999999999999999999999999999999999' as const;
const hash32 = (s: string) => keccak256(toHex(s));
const AMOUNT_IN = 52_330_000n;
const FEE = 750_000n;
const depositAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);
const planOpts = { usdg: USDG, chainId: 4663, safe: FEE_SAFE, nonce: 1n };

type Made = { order: CheckoutOrder; depositId: Hex };

/** A USDG single order whose deposit id (the id its depositErc20 carries) differs from the Relay request id, as live. */
async function makeOrder(): Promise<Made> {
  const orderId = `ord_${crypto.randomUUID().replaceAll('-', '')}`;
  const invoice = await mockProvider.createInvoice({
    productId: 'visa-us-virtual',
    amountMicros: 50_000_000n,
    recipientEmail: 'someone@example.com',
    idemKey: orderId,
  });
  const requestId = hash32(`req:${orderId}`);
  const depositId = hash32(`dep:${orderId}`);
  const calls = [
    {
      to: USDG,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEPOSITORY, AMOUNT_IN] }),
      value: 0n,
    },
    {
      to: DEPOSITORY,
      data: encodeFunctionData({
        abi: depositAbi,
        functionName: 'depositErc20',
        args: [BUYER, USDG, AMOUNT_IN, depositId],
      }),
      value: 0n,
    },
    {
      to: USDG,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FEE_SAFE, FEE] }),
      value: 0n,
    },
  ];
  const t = Date.now();
  const expiresAt = t + 30 * 60_000;
  const totalMicros = AMOUNT_IN + FEE;
  return {
    depositId,
    order: {
      orderId,
      status: 'built',
      buyer: BUYER,
      productId: 'visa-us-virtual',
      amountMicros: '50000000',
      recipientEmailHash: hash32('someone@example.com'),
      invoiceId: invoice.invoiceId,
      invoiceExpiresAt: expiresAt,
      payWith: 'USDG',
      total: totalMicros.toString(),
      relayRequestId: requestId,
      amountIn: AMOUNT_IN.toString(),
      providerFeeMicros: '2250000',
      relayFeeMicros: '80000',
      kestrelFeeMicros: FEE.toString(),
      totalMicros: totalMicros.toString(),
      maxTotalMicros: (totalMicros + 2_000_000n).toString(),
      lockedUntil: expiresAt - 600_000,
      batchHash: batchHash(calls),
      calls: calls.map((c) => ({ to: c.to, data: c.data, value: c.value.toString() })),
      createdAt: t,
    } as CheckoutOrder,
  };
}

let chain = new FakeChain();
let relayState = 'pending';
let now = () => Date.now();
const original = { ...orderDeps };
const originalReconcile = { ...reconcileDeps };

/** The buyer's honest atomic batch: approve + depositErc20(buyer, USDG, amount, id) + fee transfer, one tx. */
const payAtomic = (m: Made, o: { fee?: boolean } = {}) =>
  chain.send({
    from: BUYER,
    to: BUYER,
    logs: [
      logs.transfer(USDG, BUYER, DEPOSITORY, AMOUNT_IN),
      logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT_IN, m.depositId),
      ...(o.fee === false ? [] : [logs.transfer(USDG, BUYER, FEE_SAFE, FEE)]),
    ],
  });

/** advanceOrder, waiting out the lock when a queued job (the POST enqueues one) is moving the same order. */
async function advanceOrder(id: string) {
  for (let i = 0; i < 100; i++) {
    const r = await advanceOnce(id);
    if (r !== null) return r;
    await Bun.sleep(20);
  }
  return null;
}

async function status(id: string) {
  return (await repo.getOrder(id))?.status;
}

/** Claims as (tx, log) keys; empty before the redesign (no table). */
async function claimKeys(): Promise<string[]> {
  const [t] = (await getDb().execute(sql`select to_regclass('payment_claims') as t`)) as unknown as {
    t: string | null;
  }[];
  if (!t?.t) return [];
  const rows = (await getDb().execute(
    sql`select chain_id, tx_hash, log_index from payment_claims`,
  )) as unknown as { chain_id: number; tx_hash: string; log_index: number }[];
  return rows.map((r) => `${r.chain_id}:${r.tx_hash}:${r.log_index}`);
}

beforeAll(async () => {
  await runMigrations(config.DATABASE_URL);
});
beforeEach(async () => {
  const present = (await getDb().execute(
    sql`select tablename from pg_tables where schemaname = 'public' and tablename in
        ('payment_claims','payment_hints','audit_log','refunds','receipts','ledger_entries','cards','provider_events','built_ops','orders')`,
  )) as unknown as { tablename: string }[];
  await getDb().execute(
    sql.raw(`TRUNCATE ${present.map((p) => p.tablename).join(', ')} RESTART IDENTITY CASCADE`),
  );
  const redis = getRedis();
  // a landing counts the paid card on the wallet window (r2-money-01): every test starts with empty windows
  const keys = [
    ...(await redis.keys('provider:*')),
    ...(await redis.keys('kestrel:*')),
    ...(await redis.keys('fraud:vel:*')),
  ];
  if (keys.length) await redis.del(...keys);
  chain = new FakeChain(4663, crypto.randomUUID());
  relayState = 'pending';
  now = () => Date.now();
  orderDeps.receipts = () => chain.reader() as any;
  (orderDeps as any).logs = () => chain.reader();
  orderDeps.relayStatus = async () => relayState as any;
  orderDeps.now = () => now();
  orderDeps.alert = async () => false;
  orderDeps.provider = () => mockProvider;
  reconcileDeps.now = () => now();
  reconcileDeps.alert = async () => false;
  reconcileDeps.sweepRelayRefunds = async () => ({ checked: 0, refunded: 0 });
  reconcileDeps.provider = () => mockProvider;
});
afterAll(async () => {
  Object.assign(orderDeps, original);
  Object.assign(reconcileDeps, originalReconcile);
  await closeOrdersQueue();
  await closeDb();
  await closeRedis();
});

describe('r1b-money-01: one payment credits one order', () => {
  test('fee evasion: B pays only its deposit and reports A batch as its fee; B gets no card, one fee on the ledger', async () => {
    const a = await makeOrder();
    const b = await makeOrder();
    await repo.recordBuiltOrder(a.order);
    await repo.recordBuiltOrder(b.order);
    const tA = payAtomic(a);
    await repo.submitTx(a.order.orderId, tA);
    const tB = payAtomic(b, { fee: false });
    // B reports [its deposit, A's batch]: A's fee transfer must not count for B
    await repo.submitTx(b.order.orderId, [tB, tA]).catch(() => undefined);
    relayState = 'success';
    await mockControl.markPaid(a.order.invoiceId);
    await mockControl.markPaid(b.order.invoiceId);
    await advanceOrder(a.order.orderId);
    await advanceOrder(b.order.orderId);
    expect(await status(a.order.orderId)).toBe('fulfilled');
    expect(await status(b.order.orderId)).not.toBe('fulfilled');
    expect(await status(b.order.orderId)).not.toBe('landed');
    const fees = await getDb().select().from(ledgerEntries).where(eq(ledgerEntries.account, 'fee_safe'));
    expect(fees.reduce((s, r) => s + r.debit, 0n)).toBe(FEE);
    const keys = await claimKeys();
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('fake deposit: B reports [any successful tx, A batch] and never lands; no deposit posting, no refund offer', async () => {
    const a = await makeOrder();
    const b = await makeOrder();
    await repo.recordBuiltOrder(a.order);
    await repo.recordBuiltOrder(b.order);
    const tA = payAtomic(a);
    await repo.submitTx(a.order.orderId, tA);
    const junk = chain.send({ from: BUYER, to: STRANGER });
    await repo.submitTx(b.order.orderId, [junk, tA]).catch(() => undefined);
    expect(await advanceOrder(b.order.orderId)).toBe('built');
    expect((await repo.ledgerRefs(b.order.orderId)).has('deposit')).toBe(false);
    // past the invoice expiry with the invoice unpaid: expired, never review with a fake deposit
    now = () => Date.now() + 3 * 3600_000;
    await advanceOrder(b.order.orderId);
    expect(await status(b.order.orderId)).toBe('expired');
    expect((await repo.ledgerRefs(b.order.orderId)).has('deposit')).toBe(false);
  });

  test('skeptic: the exploit-2 order never carries a deposit ref, so no refund can be built on it', async () => {
    const a = await makeOrder();
    const b = await makeOrder();
    await repo.recordBuiltOrder(a.order);
    await repo.recordBuiltOrder(b.order);
    const tA = payAtomic(a);
    await repo.submitTx(a.order.orderId, tA);
    const junk = chain.send({ from: BUYER, to: STRANGER });
    await repo.submitTx(b.order.orderId, [junk, tA]).catch(() => undefined);
    await advanceOrder(b.order.orderId);
    await mockControl.markPaid(b.order.invoiceId); // even if the invoice shows paid somehow
    now = () => Date.now() + 3 * 3600_000;
    await advanceOrder(b.order.orderId);
    const row = await repo.getOrder(b.order.orderId);
    expect(row?.reviewReason).not.toBe('relay_stuck');
    expect((await repo.ledgerRefs(b.order.orderId)).has('deposit')).toBe(false);
  });
});

describe('r1b-money-02: a stranger cannot hold a paid order', () => {
  test('garbage hash first: the buyer real hash is still taken (202) and the order lands and gets its card', async () => {
    const o = await makeOrder();
    await repo.recordBuiltOrder(o.order);
    const app = createApp();
    const post = (hashes: string[]) =>
      app.request(`/v1/checkout/${o.order.orderId}/submitted`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ txHashes: hashes }),
      });
    expect((await post([hash32('never-mined')])).status).toBe(202);
    const real = payAtomic(o);
    expect((await post([real])).status).toBe(202);
    // and more junk after the buyer
    expect((await post([hash32('never-mined-2')])).status).toBe(202);
    expect(await advanceOrder(o.order.orderId)).toBe('landed');
    relayState = 'success';
    await mockControl.markPaid(o.order.invoiceId);
    expect(await advanceOrder(o.order.orderId)).toBe('fulfilled');
  });

  test('skeptic: the buyer paid but only a stranger reported (junk): the worker finds the payment on chain', async () => {
    const o = await makeOrder();
    await repo.recordBuiltOrder(o.order);
    await repo.submitTx(o.order.orderId, hash32('never-mined-x')).catch(() => undefined);
    payAtomic(o); // the buyer's tx exists on chain; its hash was never reported
    relayState = 'success';
    await mockControl.markPaid(o.order.invoiceId);
    now = () => Date.now() + 60_000; // past the short grace period
    await advanceOrder(o.order.orderId);
    expect(await status(o.order.orderId)).toBe('fulfilled');
  });

  test('skeptic: a paid order stuck in review has an owner exit: attach the payment, then it gets its card', async () => {
    const o = await makeOrder();
    await repo.recordBuiltOrder(o.order);
    // an order that went to review before it could be found (as on the old tree)
    await repo.transition(o.order.orderId, 'built', 'review', {
      actor: 'worker',
      reason: 'submitted_tx_missing_after_expiry',
    });
    const real = payAtomic(o);
    await mockControl.markPaid(o.order.invoiceId);
    await expect(owner.markDelivered(o.order.orderId, { reason: 'buyer really paid' })).rejects.toThrow();
    const attach = (owner as any).attachPayment as
      | ((id: string, a: { txHashes: string[]; reason: string }) => Promise<{ status: string }>)
      | undefined;
    expect(typeof attach).toBe('function');
    const row = await attach?.(o.order.orderId, { txHashes: [real], reason: 'buyer sent the tx hash' });
    expect(row?.status).toBe('landed');
    relayState = 'success';
    expect(await advanceOrder(o.order.orderId)).toBe('fulfilled');
  });

  test('attach refuses a tx that does not carry this order payment', async () => {
    const a = await makeOrder();
    const b = await makeOrder();
    await repo.recordBuiltOrder(a.order);
    await repo.recordBuiltOrder(b.order);
    await repo.transition(b.order.orderId, 'built', 'review', { actor: 'worker', reason: 'test' });
    const tA = payAtomic(a);
    const attach = (owner as any).attachPayment;
    expect(typeof attach).toBe('function');
    await expect(attach(b.order.orderId, { txHashes: [tA], reason: 'wrong tx' })).rejects.toThrow();
    expect(await status(b.order.orderId)).toBe('review');
  });
});

describe('r1b-money-03: refunds and owner exits need proven money', () => {
  test('review with no landed deposit: no refund plan, and recordOwnerRefund refuses', async () => {
    const o = await makeOrder();
    await repo.recordBuiltOrder(o.order);
    await repo.submitTx(o.order.orderId, hash32('never-mined-2')).catch(() => undefined);
    await mockControl.markPaid(o.order.invoiceId);
    now = () => o.order.invoiceExpiresAt + 31 * 60_000;
    await advanceOrder(o.order.orderId);
    const row = await repo.getOrder(o.order.orderId);
    expect(row?.status).toBe('review');
    expect((await repo.ledgerRefs(o.order.orderId)).size).toBe(0);
    const evidence =
      typeof (owner as any).refundEvidence === 'function'
        ? await (owner as any).refundEvidence(o.order.orderId)
        : undefined;
    expect(() => (refund.refundPlan as any)(row, planOpts, evidence)).toThrow();
    await expect(
      repo.recordOwnerRefund(o.order.orderId, {
        txHash: hash32('owner-refund'),
        amount: AMOUNT_IN + FEE,
        reason: 'x',
      }),
    ).rejects.toThrow();
    expect(await status(o.order.orderId)).toBe('review');
  });

  test('a review order with no claim and an unpaid invoice: still no refund plan', async () => {
    const o = await makeOrder();
    await repo.recordBuiltOrder(o.order);
    await repo.transition(o.order.orderId, 'built', 'review', { actor: 'worker', reason: 'test' });
    const row = await repo.getOrder(o.order.orderId);
    const evidence =
      typeof (owner as any).refundEvidence === 'function'
        ? await (owner as any).refundEvidence(o.order.orderId)
        : undefined;
    expect(() => (refund.refundPlan as any)(row, planOpts, evidence)).toThrow();
  });

  test('a proven deposit with the invoice already paid: no refund (deliver instead)', async () => {
    const o = await makeOrder();
    await repo.recordBuiltOrder(o.order);
    const t = payAtomic(o);
    await repo.submitTx(o.order.orderId, t);
    expect(await advanceOrder(o.order.orderId)).toBe('landed');
    relayState = 'failure';
    await advanceOrder(o.order.orderId);
    expect(await status(o.order.orderId)).toBe('review');
    await mockControl.markPaid(o.order.invoiceId);
    const row = await repo.getOrder(o.order.orderId);
    const evidence =
      typeof (owner as any).refundEvidence === 'function'
        ? await (owner as any).refundEvidence(o.order.orderId)
        : undefined;
    expect(() => (refund.refundPlan as any)(row, planOpts, evidence)).toThrow();
    await expect(
      repo.recordOwnerRefund(o.order.orderId, {
        txHash: hash32('owner-refund-2'),
        amount: AMOUNT_IN + FEE,
        reason: 'x',
      }),
    ).rejects.toThrow();
  });

  test('a proven deposit, invoice unpaid: the plan offers at most what the chain proves', async () => {
    const o = await makeOrder();
    await repo.recordBuiltOrder(o.order);
    await repo.submitTx(o.order.orderId, payAtomic(o));
    expect(await advanceOrder(o.order.orderId)).toBe('landed');
    relayState = 'failure';
    await advanceOrder(o.order.orderId);
    const row = await repo.getOrder(o.order.orderId);
    expect(row?.status).toBe('review');
    const evidence = await (owner as any).refundEvidence?.(o.order.orderId);
    const plan = (refund.refundPlan as any)(row, planOpts, evidence);
    expect(BigInt(plan.amountMicros)).toBe(AMOUNT_IN + FEE);
    expect(plan.depositTx).toBeTruthy();
    // the owners' refund from the fee Safe, mined after the deposit (recordOwnerRefund reads it on chain)
    const realSafe = (orderSettings as any).feeSafe;
    (orderSettings as any).feeSafe = () => FEE_SAFE;
    const refundTx = chain.send({
      from: FEE_SAFE,
      to: USDG,
      logs: [logs.transfer(USDG, FEE_SAFE, BUYER, AMOUNT_IN + FEE)],
    });
    try {
      const done = await repo.recordOwnerRefund(o.order.orderId, {
        txHash: refundTx,
        amount: AMOUNT_IN + FEE,
        reason: 'Relay failed',
      });
      expect(done.status).toBe('refunded');
    } finally {
      (orderSettings as any).feeSafe = realSafe;
    }
  });
});

describe('r1b-money-04: the Relay request id is the one the status check names', () => {
  const base = () => RelayQuoteResponse.parse(structuredClone(fixture)) as RelayQuote;
  const expectFor = {
    buyer: BUYER,
    originChainId: 4663,
    originCurrency: USDG,
    recipient: '0x2222222222222222222222222222222222222222',
    destChainId: 56,
    destCurrency: BSC_USDT,
    outUnits: 52_250_000_000_000_000_000n,
    maxIn: 53_500_000n,
    allowedTargets: [DEPOSITORY.toLowerCase()],
  };
  test('a status check naming another request id is refused', () => {
    const raw = structuredClone(fixture) as any;
    raw.steps[1].items[0].check.endpoint = `/intents/status?requestId=${hash32('another')}`;
    const q = RelayQuoteResponse.parse(raw) as RelayQuote;
    let err: unknown;
    try {
      assertQuoteIsSafe(q, expectFor);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(QuoteRefused);
  });
  test('the live quote still passes; its deposit id (the chain key) is the protocol order id', () => {
    const c = assertQuoteIsSafe(base(), expectFor) as any;
    expect(c.depositId ?? null).toBe((fixture as any).protocol.v2.orderId.toLowerCase());
  });
});

describe('r1b-money-06/07: decode leftovers', () => {
  const DEP2 = '0x4444444444444444444444444444444444444444';
  const allowed: Allowed = { buyer: BUYER, usdg: USDG, depositories: [DEPOSITORY, DEP2], feeSafe: FEE_SAFE };
  const dep = (id: Hex, to: string = DEPOSITORY): Call => ({
    to: to as Hex,
    data: encodeFunctionData({ abi: depositAbi, functionName: 'depositErc20', args: [BUYER, USDG, 10n, id] }),
    value: 0n,
  });
  const approve = (spender: string, n = 10n): Call => ({
    to: USDG,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender as Hex, n] }),
    value: 0n,
  });
  const refusal = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      if (e instanceof DecodeRefused) return e.why;
      throw e;
    }
    return 'accepted';
  };
  test('-06: an approval to another depository than the deposit is refused', () => {
    expect(refusal(() => decodeCheckoutBatch([approve(DEP2), dep(hash32('x'))], allowed, 10n))).not.toBe(
      'accepted',
    );
  });
  test('-06: a deposit carrying another id than the order is refused', () => {
    const id = hash32('order');
    expect(
      refusal(() =>
        decodeCheckoutBatch([approve(DEPOSITORY), dep(id)], { ...allowed, depositId: id } as any, 10n),
      ),
    ).toBe('accepted');
    expect(
      refusal(() =>
        decodeCheckoutBatch(
          [approve(DEPOSITORY), dep(hash32('other'))],
          { ...allowed, depositId: id } as any,
          10n,
        ),
      ),
    ).not.toBe('accepted');
  });
  test('-07: a permit domain other than {Global Dollar, 1} is refused', () => {
    const CHECKOUT = '0x5555555555555555555555555555555555555555' as const;
    const order = {
      orderId: pad('0x0123', { size: 32 }),
      relayRequestId: hash32('id'),
      payer: BUYER,
      depository: DEPOSITORY,
      depositAmount: 10n,
      feeAmount: 1n,
      feeSafe: FEE_SAFE,
      deadline: 1_800_000_000n,
    };
    const call: Call = {
      to: CHECKOUT,
      data: encodeFunctionData({
        abi: checkoutPayAbi,
        functionName: 'payWithPermit',
        args: [
          { ...order, payer: BUYER, depository: DEPOSITORY, feeSafe: FEE_SAFE },
          order.deadline,
          27,
          pad('0x11', { size: 32 }),
          pad('0x22', { size: 32 }),
        ],
      }),
      value: 0n,
    };
    const permit = (name: string, version: string) => ({
      domain: { name, version, chainId: 4663, verifyingContract: USDG },
      types: PERMIT_TYPES,
      primaryType: 'Permit',
      message: { owner: BUYER, spender: CHECKOUT, value: 11n, nonce: 0n, deadline: order.deadline },
    });
    const run = (name: string, version: string) =>
      refusal(() =>
        decodeCheckoutBatch([call], { ...allowed, checkout: CHECKOUT }, 11n, 'USDG', {
          order,
          permit: permit(name, version),
        }),
      );
    expect(run('Global Dollar', '1')).toBe('accepted');
    expect(run('Global Doller', '1')).not.toBe('accepted');
    expect(run('Global Dollar', '2')).not.toBe('accepted');
  });
});

describe('r1b-money-08: reconciliation counts claims against the ledger', () => {
  test('a deposit or fee posting without an on-chain claim is a mismatch', async () => {
    const o = await makeOrder();
    await repo.recordBuiltOrder(o.order);
    await repo.transition(o.order.orderId, 'built', 'landed', { actor: 'worker' });
    await postLedger(getDb(), {
      ref: `deposit:${o.order.orderId}`,
      orderId: o.order.orderId,
      debitAccount: 'relay_in_flight',
      creditAccount: 'buyer',
      usdMicros: AMOUNT_IN,
      assetAmt: AMOUNT_IN,
      asset: 'USDG',
    });
    const report = await runReconcile({ alert: false, closeRelayRefunds: false });
    expect(report.mismatches.map((m) => m.kind)).toContain('ledger_posting_without_claim');
  });
  test('an honest landing reconciles clean on claims', async () => {
    const o = await makeOrder();
    await repo.recordBuiltOrder(o.order);
    await repo.submitTx(o.order.orderId, payAtomic(o));
    expect(await advanceOrder(o.order.orderId)).toBe('landed');
    const report = await runReconcile({ alert: false, closeRelayRefunds: false });
    expect(report.mismatches.filter((m) => m.kind.includes('claim'))).toEqual([]);
    expect((report.counts as any).claims).toBe(2);
  });
});

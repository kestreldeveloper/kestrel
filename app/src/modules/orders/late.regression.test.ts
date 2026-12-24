// Payments mined after their order expired (late.ts): found by one periodic search or a reported hash, judged by the
// same matcher as any payment, moved to review once, never issued, refunded once. Also the org order list's
// loadPaidMicros and the list of the money queue's schedulers.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex, keccak256, parseAbi, toHex } from 'viem';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { batches, orders, orgMembers, orgOrders, orgs } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { submitBatchPayment } from '../batches/service';
import { batchHash, type CheckoutOrder } from '../checkout/service';
import { listOrgOrders } from '../orgs/repository';
import { mockProvider } from '../provider/mock';
import { scheduleSettlementJobs } from '../settlement/jobs';
import { runReconcile } from '../settlement/reconcile';
import { advanceOrder as advanceOnce, orderDeps, orderSettings } from './advance';
import { heldPayment, holdPayment, LATE_REASON, lateSettings, searchLatePayments } from './late';
import { attachPayment, refundEvidence } from './owner';
import { claimsForOrder } from './payments';
import { provenRefund } from './refund';
import { relayRefundDeps, sweepRelayRefunds } from './relay-refund';
import * as repo from './repository';
import { FakeChain, logs } from './testchain';
import { closeOrdersQueue, SCHEDULERS } from './worker';

const USDG = config.USDG_ADDRESS.toLowerCase() as `0x${string}`;
const DEPOSITORY = config.RELAY_ALLOWED_TARGETS[0]?.toLowerCase() as `0x${string}`;
const FEE_SAFE = '0x00000000000000000000000000000000000fee05' as const;
const BUYER = '0x1111111111111111111111111111111111111111' as const;
const STRANGER = '0x9999999999999999999999999999999999999999' as const;
const AMOUNT = 52_330_000n;
const FEE = 750_000n;
const WEI = 17_443_333_333_333_333n;
const WEI_FEE = 250_000_000_000_000n;
const hash32 = (s: string) => keccak256(toHex(s));
const depositAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);

let chain = new FakeChain();
let seed = 'chain';
let now = Date.now();
let relayState = 'pending';
let alerts: { key: string; level: string; details: Record<string, unknown> }[] = [];
const original = { ...orderDeps };
const originalCheckout = orderSettings.checkout;
const originalLate = { ...lateSettings };
const originalRefund = { ...relayRefundDeps };

type Made = { id: string; depositId: Hex; invoiceId: string };

async function newOrder(
  tag: string,
  asset: 'USDG' | 'ETH' = 'USDG',
  more: Partial<CheckoutOrder> = {},
): Promise<Made> {
  const id = `ord_${keccak256(toHex(`${tag}:${Math.random()}`)).slice(2, 34)}`;
  const invoice = await mockProvider.createInvoice({
    productId: 'visa-us-virtual',
    amountMicros: 50_000_000n,
    recipientEmail: `${tag}@example.com`,
    idemKey: id,
  });
  const depositId = hash32(`dep:${id}`);
  const eth = asset === 'ETH';
  const calls = eth
    ? [
        {
          to: DEPOSITORY,
          data: encodeFunctionData({
            abi: depositAbi,
            functionName: 'depositNative',
            args: [BUYER, depositId],
          }),
          value: WEI,
        },
        { to: FEE_SAFE, data: '0x' as Hex, value: WEI_FEE },
      ]
    : [
        {
          to: USDG,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEPOSITORY, AMOUNT] }),
          value: 0n,
        },
        {
          to: DEPOSITORY,
          data: encodeFunctionData({
            abi: depositAbi,
            functionName: 'depositErc20',
            args: [BUYER, USDG, AMOUNT, depositId],
          }),
          value: 0n,
        },
        {
          to: USDG,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FEE_SAFE, FEE] }),
          value: 0n,
        },
      ];
  const expiresAt = now + 30 * 60_000;
  const totalMicros = AMOUNT + FEE;
  await repo.recordBuiltOrder({
    orderId: id,
    status: 'built',
    buyer: BUYER,
    productId: 'visa-us-virtual',
    amountMicros: '50000000',
    recipientEmailHash: hash32(`${tag}@example.com`),
    invoiceId: invoice.invoiceId,
    invoiceExpiresAt: expiresAt,
    payWith: asset,
    ...(eth ? { ethUsdPrice8: '300000000000' } : {}),
    total: (eth ? WEI + WEI_FEE : totalMicros).toString(),
    relayRequestId: hash32(`req:${id}`),
    amountIn: (eth ? WEI : AMOUNT).toString(),
    providerFeeMicros: '2250000',
    relayFeeMicros: '80000',
    kestrelFeeMicros: FEE.toString(),
    totalMicros: totalMicros.toString(),
    maxTotalMicros: (totalMicros + 2_000_000n).toString(),
    lockedUntil: Math.floor((expiresAt - 600_000) / 1000) * 1000,
    batchHash: batchHash(calls),
    calls: calls.map((c) => ({ to: c.to, data: c.data, value: c.value.toString() })),
    createdAt: now,
    ...more,
  } as CheckoutOrder);
  return { id, depositId, invoiceId: invoice.invoiceId };
}

const usdgLogs = (depositId: Hex, amount = AMOUNT, from: string = BUYER) => [
  logs.transfer(USDG, from, DEPOSITORY, amount),
  logs.deposit(DEPOSITORY, BUYER, USDG, amount, depositId),
];
const feeLog = () => logs.transfer(USDG, BUYER, FEE_SAFE, FEE);
/** The buyer's whole payment in one transaction. */
const pay = (depositId: Hex) =>
  chain.send({ from: BUYER, to: DEPOSITORY, logs: [...usdgLogs(depositId), feeLog()] });
const ethDeposit = (from: string, depositId: Hex) =>
  chain.send({
    from,
    to: DEPOSITORY,
    value: WEI,
    logs: [logs.nativeDeposit(DEPOSITORY, BUYER, WEI, depositId)],
  });

async function advance(id: string) {
  for (let i = 0; i < 100; i++) {
    const r = await advanceOnce(id);
    if (r !== null) return r;
    await Bun.sleep(20);
  }
  return null;
}
const status = async (id: string) => (await repo.getOrder(id))?.status;
const refs = async (id: string) => [...(await repo.ledgerRefs(id))].sort();
const critical = () => alerts.filter((a) => a.level === 'critical');

/** Built, then expired by the worker's own step: nothing was paid when its invoice ended. */
async function expiredOrder(tag: string, asset: 'USDG' | 'ETH' = 'USDG', more: Partial<CheckoutOrder> = {}) {
  const o = await newOrder(tag, asset, more);
  now += 31 * 60_000;
  expect(await advance(o.id)).toBe('expired');
  return o;
}
/** Time passes and the head moves on past the lag of the search. */
function later(ms = 10 * 60_000) {
  now += ms;
  chain.mine(2_000n);
}

beforeAll(async () => {
  await runMigrations(config.DATABASE_URL);
});
beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE payment_claims, payment_hints, batch_rows, batches, org_orders, orgs, audit_log, refunds, receipts,
        ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
  );
  const redis = getRedis();
  const keys = [
    ...(await redis.keys('provider:*')),
    ...(await redis.keys('kestrel:*')),
    ...(await redis.keys('fraud:vel:*')),
  ];
  if (keys.length) await redis.del(...keys);
  seed = crypto.randomUUID();
  chain = new FakeChain(4663, seed);
  now = Date.now();
  relayState = 'pending';
  orderDeps.receipts = () => chain.reader() as never;
  orderDeps.logs = () => chain.reader() as never;
  orderDeps.relayStatus = async () => relayState as never;
  orderDeps.now = () => now;
  alerts = [];
  orderDeps.alert = async (key, level, _message, details = {}) => {
    alerts.push({ key, level, details });
    return true;
  };
  orderDeps.provider = () => mockProvider;
  orderSettings.checkout = () => '';
  Object.assign(lateSettings, originalLate);
});
afterAll(async () => {
  Object.assign(orderDeps, original);
  Object.assign(lateSettings, originalLate);
  Object.assign(relayRefundDeps, originalRefund);
  orderSettings.checkout = originalCheckout;
  await closeOrdersQueue();
  await closeDb();
  await closeRedis();
});

describe('a payment mined after its order expired', () => {
  test('is found by the search: review with its claims, ledger and one alert, never issued', async () => {
    const o = await expiredOrder('late');
    const unpaid = await expiredOrder('unpaid');
    const tx = pay(o.depositId);
    later();
    expect(await searchLatePayments()).toEqual({ found: 1, moved: 1 });
    const row = await repo.getOrder(o.id);
    expect(row).toMatchObject({ status: 'review', reviewReason: LATE_REASON, txHash: tx, landedAt: null });
    expect((await claimsForOrder(o.id)).map((c) => c.kind).sort()).toEqual(['deposit', 'fee', 'funding']);
    expect(await refs(o.id)).toEqual(['deposit', 'fee']);
    expect(critical()).toHaveLength(1);
    expect(critical()[0]?.details).toMatchObject({ orderId: o.id, txHash: tx, reason: LATE_REASON });
    // once: later runs and steps change nothing, and no card is issued for it
    later();
    expect(await searchLatePayments()).toEqual({ found: 0, moved: 0 });
    expect(await advance(o.id)).toBe('review');
    expect(critical()).toHaveLength(1);
    expect((await repo.getOrder(o.id))?.version).toBe(row?.version as number);
    // nothing was paid for the other one
    expect(await status(unpaid.id)).toBe('expired');
    // the daily reconciliation has nothing to say about either
    const r = await runReconcile({ alert: false, closeRelayRefunds: false });
    expect(r.mismatches.filter((m) => m.orderId === o.id || m.orderId === unpaid.id)).toEqual([]);
  }, 60_000);

  test('one search covers every expired order, and no order means no RPC call', async () => {
    await searchLatePayments();
    expect(chain.logQueries).toBe(0);
    const made: Made[] = [];
    for (let i = 0; i < 4; i++) made.push(await newOrder(`many-${i}`));
    now += 31 * 60_000;
    for (const o of made) expect(await advance(o.id)).toBe('expired');
    const paid = made.slice(0, 2);
    for (const o of paid) pay(o.depositId);
    later();
    const before = chain.logQueries;
    expect(await searchLatePayments()).toEqual({ found: 2, moved: 2 });
    expect(chain.logQueries - before).toBe(1);
  }, 60_000);

  test('a wrong amount, a stranger’s money or another token never moves it', async () => {
    const less = await expiredOrder('less');
    const stranger = await expiredOrder('stranger');
    const eth = await expiredOrder('eth', 'ETH');
    chain.send({ from: BUYER, to: DEPOSITORY, logs: [...usdgLogs(less.depositId, AMOUNT - 1n), feeLog()] });
    const theirs = chain.send({
      from: STRANGER,
      to: DEPOSITORY,
      logs: [...usdgLogs(stranger.depositId, AMOUNT, STRANGER), feeLog()],
    });
    ethDeposit(STRANGER, eth.depositId);
    later();
    expect((await searchLatePayments()).moved).toBe(0);
    // reporting the hash does not help either
    await repo.submitTx(stranger.id, theirs);
    await advance(stranger.id);
    for (const o of [less, stranger, eth]) {
      expect(await status(o.id)).toBe('expired');
      expect(await claimsForOrder(o.id)).toHaveLength(0);
      expect(await refs(o.id)).toEqual([]);
    }
    expect(critical()).toHaveLength(0);
  }, 60_000);

  test('an RPC failure and a restart skip no block; a long outage alerts', async () => {
    const o = await expiredOrder('outage');
    later();
    await searchLatePayments();
    pay(o.depositId);
    later();
    chain.logsDown = true;
    lateSettings.alertAfterFails = 2;
    await searchLatePayments();
    expect(alerts).toHaveLength(0);
    await searchLatePayments();
    expect(alerts.map((a) => a.key)).toEqual(['late-payment-search']);
    expect(await status(o.id)).toBe('expired');
    now += 2 * 3600_000; // the chain moved far on meanwhile: read in chunks
    chain.mine(50_000n);
    chain.logsDown = false;
    expect(await searchLatePayments()).toEqual({ found: 1, moved: 1 });
    expect(await status(o.id)).toBe('review');
  }, 60_000);

  test('a found payment whose transaction cannot be read yet is kept until it can', async () => {
    const o = await expiredOrder('unread');
    pay(o.depositId);
    later();
    const reader = chain.reader();
    orderDeps.receipts = () =>
      ({
        ...reader,
        getTransactionReceipt: async () => {
          throw new Error('rpc down');
        },
      }) as never;
    expect(await searchLatePayments()).toEqual({ found: 1, moved: 0 });
    expect(await status(o.id)).toBe('expired');
    orderDeps.receipts = () => chain.reader() as never;
    expect(await searchLatePayments()).toEqual({ found: 0, moved: 1 });
    expect(await status(o.id)).toBe('review');
  }, 60_000);

  test('a payment missed while its order was still open is held, and found when the order expires', async () => {
    const other = await expiredOrder('watched');
    const o = await newOrder('open');
    later();
    await searchLatePayments();
    // the RPC is down for longer than the built step looks back, and the buyer pays meanwhile
    const tx = pay(o.depositId);
    now += 6 * 60_000;
    chain.mine(4_000n);
    expect(await advance(o.id)).toBe('built');
    await searchLatePayments();
    expect(await heldPayment(o.id)).toEqual([tx]);
    now += 31 * 60_000;
    chain.mine(15_000n);
    expect(await advance(o.id)).toBe('review');
    expect(await repo.getOrder(o.id)).toMatchObject({ reviewReason: LATE_REASON, txHash: tx });
    expect(critical()).toHaveLength(1);
    expect(await heldPayment(o.id)).toEqual([]);
    expect(await status(other.id)).toBe('expired');
  }, 60_000);

  test('an open order paid in time lands as always, whichever step sees its payment first', async () => {
    const o = await newOrder('in-time');
    pay(o.depositId);
    later();
    expect(await searchLatePayments()).toEqual({ found: 1, moved: 1 });
    expect(await status(o.id)).toBe('landed');
    expect(await heldPayment(o.id)).toEqual([]);
    expect(alerts).toHaveLength(0);
  }, 60_000);

  test('deposits of a worthless token with the same id are not looked at and push nothing out', async () => {
    const o = await expiredOrder('junk-token');
    const unpaid = await expiredOrder('junk-only');
    const tx = pay(o.depositId);
    for (const { depositId } of [o, unpaid])
      chain.send({
        from: STRANGER,
        to: DEPOSITORY,
        logs: Array.from({ length: 8 }, () => logs.deposit(DEPOSITORY, BUYER, STRANGER, AMOUNT, depositId)),
      });
    later();
    expect(await searchLatePayments()).toEqual({ found: 1, moved: 1 });
    expect((await repo.getOrder(o.id))?.txHash).toBe(tx);
  }, 60_000);

  test('nor do whole deposits that a stranger paid for, however many', async () => {
    const o = await expiredOrder('junk-usdg');
    const junk = () =>
      chain.send({ from: STRANGER, to: DEPOSITORY, logs: usdgLogs(o.depositId, AMOUNT, STRANGER) });
    for (let i = 0; i < 10; i++) junk();
    const tx = pay(o.depositId);
    for (let i = 0; i < 10; i++) junk();
    later();
    for (let i = 0; i < 3; i++) await searchLatePayments();
    expect(await repo.getOrder(o.id)).toMatchObject({ status: 'review', txHash: tx });
    expect(await heldPayment(o.id)).toEqual([]);
  }, 60_000);

  test('a payment held while others are being judged is not dropped with them', async () => {
    const o = await expiredOrder('race');
    const junk = chain.send({
      from: STRANGER,
      to: DEPOSITORY,
      logs: usdgLogs(o.depositId, AMOUNT, STRANGER),
    });
    const tx = pay(o.depositId);
    await holdPayment(o.id, [junk]);
    const reader = chain.reader();
    orderDeps.receipts = () =>
      ({
        ...reader,
        getTransactionReceipt: async (a: { hash: Hex }) => {
          await holdPayment(o.id, [tx]);
          return reader.getTransactionReceipt(a);
        },
      }) as never;
    expect(await advance(o.id)).toBe('expired');
    expect(await heldPayment(o.id)).toEqual([tx]);
    chain.mine(2_000n);
    expect(await advance(o.id)).toBe('review');
  }, 60_000);

  test('a found payment that stays undecided for an hour is reported once, and its review still alerts', async () => {
    const o = await expiredOrder('stuck');
    const tx = pay(o.depositId);
    later();
    orderDeps.receipts = () =>
      ({
        ...chain.reader(),
        getTransactionReceipt: async () => {
          throw new Error('rpc down');
        },
      }) as never;
    await searchLatePayments();
    later(50 * 60_000);
    await searchLatePayments();
    expect(alerts).toHaveLength(0);
    later();
    for (let i = 0; i < 3; i++) await searchLatePayments();
    expect(alerts).toEqual([
      { key: `late-payment-stuck:${o.id}`, level: 'critical', details: { orderId: o.id, txHash: tx } },
    ]);
    orderDeps.receipts = () => chain.reader() as never;
    expect((await searchLatePayments()).moved).toBe(1);
    expect(alerts.map((a) => a.details.reason)).toEqual([undefined, LATE_REASON]);
  }, 60_000);

  test('a range that always times out is asked for in smaller pieces by the next runs', async () => {
    const o = await expiredOrder('timeouts');
    pay(o.depositId);
    later(3600_000);
    chain.mine(30_000n);
    const reader = chain.reader();
    let cooling = false;
    orderDeps.logs = () =>
      ({
        ...reader,
        // as lib/rpcPool.ts with one endpoint: after a timeout every further call fails for a while
        getLogs: async (q: Parameters<typeof reader.getLogs>[0]) => {
          cooling ||= q.toBlock - q.fromBlock > 6_000n;
          if (cooling) throw new Error('timeout');
          return reader.getLogs(q);
        },
      }) as never;
    for (let i = 0; i < 4 && (await status(o.id)) === 'expired'; i++) {
      cooling = false;
      await searchLatePayments();
    }
    expect(await status(o.id)).toBe('review');
  }, 60_000);

  test('a payment of the last minute of the 7 days is still found', async () => {
    const o = await expiredOrder('last-minute');
    now += 7 * 86_400_000 - 2 * 60_000;
    pay(o.depositId);
    later();
    expect(await searchLatePayments()).toEqual({ found: 1, moved: 1 });
    expect(await status(o.id)).toBe('review');
  }, 60_000);

  test('the search ends after 7 days; a reported hash is read at once, also then', async () => {
    const o = await expiredOrder('week');
    now += 8 * 86_400_000;
    const tx = pay(o.depositId);
    later();
    expect(await searchLatePayments()).toEqual({ found: 0, moved: 0 });
    expect(await repo.submitTx(o.id, tx)).toMatchObject({ stored: true });
    expect(await advance(o.id)).toBe('review');
    expect((await repo.getOrder(o.id))?.reviewReason).toBe(LATE_REASON);
    expect(critical()).toHaveLength(1);
  }, 60_000);

  test('a hash reported before it was mined and given up as dead is read when reported again', async () => {
    const o = await newOrder('dead-hint');
    const tx = keccak256(toHex(`${seed}:tx:1`));
    await repo.submitTx(o.id, tx, { source: 'a' });
    now += 24 * 3600_000;
    await advance(o.id);
    expect(await status(o.id)).toBe('expired');
    expect(pay(o.depositId)).toBe(tx);
    expect(await repo.submitTx(o.id, tx, { source: 'a' })).toMatchObject({ stored: true });
    expect(await advance(o.id)).toBe('review');
  }, 60_000);

  test('ETH with a fee nobody reported: the deposit alone, then the owner attaches the fee', async () => {
    const o = await expiredOrder('eth-late', 'ETH');
    const dep = ethDeposit(BUYER, o.depositId);
    // reported at once: the fee may still come, so it waits
    await repo.submitTx(o.id, dep);
    expect(await advance(o.id)).toBe('expired');
    const fee = chain.send({ from: BUYER, to: FEE_SAFE, value: WEI_FEE });
    later();
    expect((await searchLatePayments()).moved).toBe(1);
    expect(await status(o.id)).toBe('review');
    expect(await refs(o.id)).toEqual(['deposit']);
    const clean = async () =>
      (await runReconcile({ alert: false, closeRelayRefunds: false })).mismatches.filter(
        (m) => m.orderId === o.id,
      );
    expect(await clean()).toEqual([]);
    relayState = 'success';
    const row = (await repo.getOrder(o.id)) as repo.OrderRow;
    expect(provenRefund(row, await refundEvidence(o.id)).max).toBe(AMOUNT);
    const after = await attachPayment(o.id, { txHashes: [fee], reason: 'buyer sent the fee hash' });
    expect(after).toMatchObject({ status: 'review', reviewReason: LATE_REASON });
    expect(await refs(o.id)).toEqual(['deposit', 'fee']);
    expect(provenRefund(after, await refundEvidence(o.id)).max).toBe(AMOUNT + FEE);
    expect(await clean()).toEqual([]);
    // and only once
    await expect(attachPayment(o.id, { txHashes: [fee], reason: 'again' })).rejects.toThrow('landed payment');
  }, 60_000);

  test('a USDG fee sent on its own is found with the deposit', async () => {
    const o = await expiredOrder('two-tx');
    chain.send({ from: BUYER, to: DEPOSITORY, logs: usdgLogs(o.depositId) });
    chain.send({ from: BUYER, to: USDG, logs: [feeLog()] });
    later();
    expect((await searchLatePayments()).moved).toBe(1);
    expect(await refs(o.id)).toEqual(['deposit', 'fee']);
    expect(critical()[0]?.details).not.toHaveProperty('feeFound');
  }, 60_000);

  test('also when the deposit is judged many blocks later; with no fee on chain the alert says so', async () => {
    const o = await expiredOrder('old-two-tx');
    const bare = await expiredOrder('old-no-fee');
    chain.send({ from: BUYER, to: DEPOSITORY, logs: usdgLogs(o.depositId) });
    chain.send({ from: BUYER, to: USDG, logs: [feeLog()] });
    chain.mine(60_000n);
    chain.send({ from: BUYER, to: DEPOSITORY, logs: usdgLogs(bare.depositId) });
    now += 6 * 3600_000;
    chain.mine(180_000n);
    for (let i = 0; i < 2; i++) await searchLatePayments();
    expect(await refs(o.id)).toEqual(['deposit', 'fee']);
    expect(await refs(bare.id)).toEqual(['deposit']);
    const alert = (id: string) => critical().find((a) => a.details.orderId === id)?.details;
    expect(alert(o.id)).not.toHaveProperty('feeFound');
    expect(alert(bare.id)).toMatchObject({ feeFound: false });
    expect(alert(bare.id)?.feeNote).toContain('--attach-payment');
  }, 60_000);

  test('the owner attach takes an expired order to review, not to landed', async () => {
    const o = await expiredOrder('attach');
    // the state machine itself refuses the move without a matched payment
    await expect(repo.transition(o.id, 'expired', 'review', { actor: 'owner' })).rejects.toThrow(
      'proven on chain',
    );
    const tx = pay(o.depositId);
    const other = await expiredOrder('attach-other');
    await expect(attachPayment(other.id, { txHashes: [tx], reason: 'x' })).rejects.toThrow('do not pay');
    expect(await status(other.id)).toBe('expired');
    const row = await attachPayment(o.id, { txHashes: [tx], reason: 'buyer wrote to support' });
    expect(row).toMatchObject({ status: 'review', reviewReason: LATE_REASON, txHash: tx });
    expect(critical()).toHaveLength(1);
  }, 60_000);

  test('a buyer never gets both refunds: Relay’s own one is recorded and closes the owner refund', async () => {
    const o = await expiredOrder('refund');
    const tx = pay(o.depositId);
    later();
    await searchLatePayments();
    const row = (await repo.getOrder(o.id)) as repo.OrderRow;
    // the route is open, then Relay says it refunded: no owner refund in either case
    expect(() => provenRefund(row, undefined)).toThrow('proven');
    const open = await refundEvidence(o.id);
    expect(() => provenRefund(row, open)).toThrow('not final');
    relayState = 'refund';
    const back = await refundEvidence(o.id);
    expect(() => provenRefund(row, back)).toThrow('Relay refunded');
    const refundTx = chain.send({
      from: DEPOSITORY,
      to: USDG,
      logs: [logs.transfer(USDG, DEPOSITORY, BUYER, AMOUNT)],
    });
    relayRefundDeps.solvers = async () => [];
    relayRefundDeps.status = async () => ({
      status: 'refund',
      inTxHashes: [tx],
      txHashes: [refundTx],
      originChainId: 4663,
      refundFailReason: null,
    });
    expect(await sweepRelayRefunds()).toEqual({ checked: 1, refunded: 1 });
    expect(await status(o.id)).toBe('refunded');
    const done = await refundEvidence(o.id);
    expect(() => provenRefund({ ...row, status: 'refunded' }, done)).toThrow('already');
  }, 60_000);
});

describe('late card loads', () => {
  const load = (parentOrderId: string, tag: string) => newOrder(tag, 'USDG', { leg: 'topup', parentOrderId });

  test('a late first load while a second one is open: alert at once, review when that one has ended', async () => {
    const card = await newOrder('card', 'USDG', { topupRequired: true });
    const first = await load(card.id, 'load-1');
    now += 31 * 60_000;
    // the mock Provider has no invoice of this load, so its state cannot be read: expired by hand
    await repo.transition(first.id, 'built', 'expired', { actor: 'worker' });
    const second = await load(card.id, 'load-2');
    const tx = pay(first.depositId);
    later();
    expect(await searchLatePayments()).toEqual({ found: 1, moved: 0 });
    expect(await status(first.id)).toBe('expired');
    expect(critical()).toHaveLength(1);
    expect(critical()[0]?.details).toMatchObject({ orderId: first.id, txHash: tx });
    await searchLatePayments();
    expect(critical()).toHaveLength(1);
    await repo.transition(second.id, 'built', 'expired', { actor: 'worker' });
    expect((await searchLatePayments()).moved).toBe(1);
    expect(await status(first.id)).toBe('review');
    expect(critical()).toHaveLength(1);
  }, 60_000);

  test('the alert of such a load also says when its fee was not found', async () => {
    const card = await newOrder('card-no-fee', 'USDG', { topupRequired: true });
    const first = await load(card.id, 'no-fee-1');
    now += 31 * 60_000;
    await repo.transition(first.id, 'built', 'expired', { actor: 'worker' });
    await load(card.id, 'no-fee-2');
    chain.send({ from: BUYER, to: DEPOSITORY, logs: usdgLogs(first.depositId) });
    later();
    expect(await searchLatePayments()).toEqual({ found: 1, moved: 0 });
    expect(critical()[0]?.details).toMatchObject({ orderId: first.id, feeFound: false });
  }, 60_000);

  test('loadPaidMicros: paid loads count, unpaid and refunded ones do not', async () => {
    const card = await newOrder('card', 'USDG', { topupRequired: true });
    const orgId = `org_${keccak256(toHex(seed)).slice(2, 34)}`;
    await getDb().insert(orgs).values({ id: orgId, name: 'loads' });
    await getDb().insert(orgMembers).values({ id: 'mem_x', orgId, role: 'owner' });
    await getDb().update(orders).set({ orgId }).where(eq(orders.id, card.id));
    await getDb()
      .insert(orgOrders)
      .values({ orderId: card.id, orgId, memberId: 'mem_x', amountMicros: 50_000_000n });
    const list = async () => (await listOrgOrders(orgId, { limit: 10 }))[0];
    expect((await list())?.loadPaidMicros).toBe('0');
    const total = AMOUNT + FEE;
    const set = (id: string, to: 'fulfilled' | 'refunded' | 'expired' | 'landed' | 'review') =>
      getDb().update(orders).set({ status: to }).where(eq(orders.id, id));
    const a = await load(card.id, 'a');
    expect((await list())?.loadPaidMicros).toBe('0');
    await set(a.id, 'fulfilled');
    const b = await load(card.id, 'b');
    await set(b.id, 'refunded');
    const c = await load(card.id, 'c');
    await set(c.id, 'expired');
    const d = await load(card.id, 'd');
    await set(d.id, 'review'); // nothing of it is proven on chain
    expect((await list())?.loadPaidMicros).toBe(total.toString());
    await set(d.id, 'landed');
    expect(await list()).toMatchObject({
      loadPaidMicros: (2n * total).toString(),
      totalMicros: total.toString(),
    });
  }, 60_000);
});

describe('late bulk payments', () => {
  async function batch() {
    const orgId = `org_${keccak256(toHex(`o:${Math.random()}`)).slice(2, 34)}`;
    const batchId = `bat_${orgId.slice(4)}`;
    await getDb().insert(orgs).values({ id: orgId, name: 'late' });
    const payHash = hash32(`pay:${batchId}`);
    await getDb()
      .insert(batches)
      .values({
        id: batchId,
        orgId,
        csvHash: hash32(`csv:${batchId}`),
        rows: 2,
        ok: 2,
        status: 'awaiting_payment',
        payer: BUYER,
        payHash,
        payCalls: [],
        payTotal: 2n * (AMOUNT + FEE),
        payFee: 2n * FEE,
      });
    const rows: Made[] = [];
    for (let i = 0; i < 2; i++) {
      const id = `ord_${keccak256(toHex(`${batchId}:${i}`)).slice(2, 34)}`;
      const depositId = hash32(`dep:${id}`);
      const invoice = await mockProvider.createInvoice({
        productId: 'visa-us-virtual',
        amountMicros: 50_000_000n,
        recipientEmail: `row${i}@example.com`,
        idemKey: id,
      });
      await repo.insertBatchOrder(getDb(), {
        orderId: id,
        batchId,
        payer: BUYER,
        productId: 'visa-us-virtual',
        amountMicros: 50_000_000n,
        providerFeeMicros: 2_250_000n,
        relayFeeMicros: 80_000n,
        kestrelFeeMicros: FEE,
        amountIn: AMOUNT,
        maxTotalMicros: AMOUNT + FEE + 2_000_000n,
        relayRequestId: hash32(`req:${id}`),
        invoiceId: invoice.invoiceId,
        invoiceExpiresAt: new Date(now + 30 * 60_000),
        lockedUntil: new Date(now + 20 * 60_000),
        recipientEmailHash: hash32(`row${i}@example.com`),
        batchHash: payHash,
        deposit: {
          to: DEPOSITORY,
          data: encodeFunctionData({
            abi: depositAbi,
            functionName: 'depositErc20',
            args: [BUYER, USDG, AMOUNT, depositId],
          }),
          value: '0',
        },
        feeSafe: FEE_SAFE,
        createdAt: new Date(now),
      });
      rows.push({ id, depositId, invoiceId: invoice.invoiceId });
    }
    now += 31 * 60_000;
    for (const r of rows) expect(await advance(r.id)).toBe('expired');
    const payAll = () =>
      chain.send({
        from: BUYER,
        to: DEPOSITORY,
        logs: [...rows.flatMap((r) => usdgLogs(r.depositId)), logs.transfer(USDG, BUYER, FEE_SAFE, 2n * FEE)],
      });
    return { orgId, batchId, rows, payAll };
  }
  const inReview = async (rows: Made[], tx: string) => {
    for (const r of rows) {
      expect(await repo.getOrder(r.id)).toMatchObject({
        status: 'review',
        reviewReason: LATE_REASON,
        txHash: tx,
      });
      expect(await refs(r.id)).toEqual(['deposit', 'fee']);
    }
    expect(critical().map((a) => a.details.orderId)).toEqual(rows.map((r) => r.id));
  };

  test('every row is found by the search', async () => {
    const b = await batch();
    const tx = b.payAll();
    later();
    expect(await searchLatePayments()).toEqual({ found: 2, moved: 2 });
    alerts.sort((x, y) =>
      x.details.orderId === b.rows[0]?.id ? -1 : y.details.orderId === b.rows[0]?.id ? 1 : 0,
    );
    await inReview(b.rows, tx);
  }, 60_000);

  test('with no fee on chain the alert says so, and names no attach: it does not take a row of a batch', async () => {
    const b = await batch();
    chain.send({ from: BUYER, to: DEPOSITORY, logs: b.rows.flatMap((r) => usdgLogs(r.depositId)) });
    later();
    expect((await searchLatePayments()).moved).toBe(2);
    expect(critical()).toHaveLength(2);
    for (const a of critical()) {
      expect(a.details.feeFound).toBe(false);
      expect(a.details.feeNote).not.toContain('--attach-payment');
    }
  }, 60_000);

  test('a hash reported on the expired batch is read at once', async () => {
    const b = await batch();
    const tx = b.payAll();
    const out = await submitBatchPayment(b.orgId, b.batchId, [tx]);
    expect(out.stored).toBe(true);
    for (const id of out.orderIds) await advance(id);
    alerts.sort((x, y) =>
      x.details.orderId === b.rows[0]?.id ? -1 : y.details.orderId === b.rows[0]?.id ? 1 : 0,
    );
    await inReview(b.rows, tx);
  }, 60_000);

  test('the owner attach on one expired row takes the whole payment in', async () => {
    const b = await batch();
    const tx = b.payAll();
    await attachPayment((b.rows[0] as Made).id, { txHashes: [tx], reason: 'support' });
    await inReview(b.rows, tx);
  }, 60_000);
});

test('SCHEDULERS.money names every settlement job', async () => {
  const ids: string[] = [];
  await scheduleSettlementJobs({ upsertJobScheduler: async (id: string) => ids.push(id) } as never);
  expect(ids).toContain('settlement-late-payments');
  for (const id of ids) expect(SCHEDULERS.money as readonly string[]).toContain(id);
});

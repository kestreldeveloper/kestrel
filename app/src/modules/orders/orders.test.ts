import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  keccak256,
  type Log,
  parseAbi,
  toHex,
} from 'viem';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import {
  auditLog,
  builtOps,
  cards,
  ledgerEntries,
  type OrderStatus,
  orders,
  providerEvents,
  receipts as receiptsTable,
  refunds,
} from '../../db/schema';
import { AppError } from '../../lib/errors';
import { closeRedis, getRedis } from '../../lib/redis';
import { batchHash, type CheckoutOrder } from '../checkout/service';
import type { Topup } from '../checkout/topup';
import { type CardProvider, ProviderError } from '../provider';
import { mockControl, mockProvider } from '../provider/mock';
import type { RelayRequestState } from '../relay/client';
import { advanceOrder, orderDeps, orderSettings } from './advance';
import { drainProviderEvents, EVENTS_LIST } from './events';
import { checkLanded, checkNativeLanded, type ReceiptView, type TxView } from './landed';
import { markDelivered, refundEvidence } from './owner';
import { claimsForOrder, liveHints } from './payments';
import { refundPlan } from './refund';
import {
  type RelayStatusDetail,
  relayRefundDeps,
  settleRelayRefund,
  sweepRelayRefunds,
} from './relay-refund';
import {
  getOrder,
  recordBuiltOrder,
  recordCheckoutReceipt,
  recordOwnerRefund,
  StaleOrder,
  submitTx,
  transition,
} from './repository';
import {
  assertTransition,
  IllegalTransition,
  LATE_PAYMENT_ONLY,
  RELAY_REFUND_ONLY,
  TOPUP_CREDITED_ONLY,
  TRANSITIONS,
} from './states';
import { ABANDON_AFTER_MS, getTopupStatus, pollTopup, pollTopups } from './topups';
import { closeOrdersQueue, enqueueAdvance, MONEY_QUEUE, ORDERS_PREFIX, startOrderWorker } from './worker';

const USDG = config.USDG_ADDRESS as `0x${string}`;
const DEPOSITORY = config.RELAY_ALLOWED_TARGETS[0] as `0x${string}`;
const FEE_SAFE = '0x00000000000000000000000000000000000fee05' as const;
const BUYER = '0x1111111111111111111111111111111111111111' as const;
const OTHER = '0x2222222222222222222222222222222222222222' as const;
const usd = (n: number) => BigInt(n) * 1_000_000n;
const hash32 = (seed: string) => keccak256(toHex(seed));
const depositoryAbi = parseAbi([
  'function depositNative(address depositor, bytes32 id)',
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);

// ---------- fixtures ----------

type Fixture = { order: CheckoutOrder; amountIn: bigint; fee: bigint };

async function makeOrder(o: { payWith?: 'USDG' | 'ETH' } = {}): Promise<Fixture> {
  const payWith = o.payWith ?? 'USDG';
  const orderId = `ord_${crypto.randomUUID().replaceAll('-', '')}`;
  const invoice = await mockProvider.createInvoice({
    productId: 'visa-us-virtual',
    amountMicros: usd(50),
    recipientEmail: 'someone@example.com',
    idemKey: orderId,
  });
  const requestId = hash32(orderId);
  const feeMicros = 750_000n;
  let amountIn: bigint;
  let fee: bigint;
  let calls: { to: `0x${string}`; data: Hex; value: bigint }[];
  if (payWith === 'ETH') {
    amountIn = 17_443_333_333_333_333n; // wei
    fee = 250_000_000_000_000n;
    calls = [
      {
        to: DEPOSITORY,
        data: encodeFunctionData({
          abi: depositoryAbi,
          functionName: 'depositNative',
          args: [BUYER, requestId],
        }),
        value: amountIn,
      },
      { to: FEE_SAFE, data: '0x', value: fee },
    ];
  } else {
    amountIn = 52_330_000n;
    fee = feeMicros;
    calls = [
      {
        to: USDG,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEPOSITORY, amountIn] }),
        value: 0n,
      },
      {
        to: DEPOSITORY,
        data: encodeFunctionData({
          abi: depositoryAbi,
          functionName: 'depositErc20',
          args: [BUYER, USDG, amountIn, requestId],
        }),
        value: 0n,
      },
      {
        to: USDG,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FEE_SAFE, fee] }),
        value: 0n,
      },
    ];
  }
  const now = Date.now();
  const expiresAt = now + 30 * 60_000;
  const totalMicros = 52_330_000n + feeMicros;
  return {
    amountIn,
    fee,
    order: {
      orderId,
      status: 'built',
      buyer: BUYER,
      productId: 'visa-us-virtual',
      amountMicros: usd(50).toString(),
      recipientEmailHash: hash32('someone@example.com'),
      invoiceId: invoice.invoiceId,
      invoiceExpiresAt: expiresAt,
      payWith,
      ...(payWith === 'ETH' ? { ethUsdPrice8: '300000000000' } : {}),
      total: (amountIn + fee).toString(),
      relayRequestId: requestId,
      amountIn: amountIn.toString(),
      providerFeeMicros: '2250000',
      relayFeeMicros: '80000',
      kestrelFeeMicros: feeMicros.toString(),
      totalMicros: totalMicros.toString(),
      maxTotalMicros: (totalMicros + 2_000_000n).toString(),
      lockedUntil: expiresAt - 600_000,
      batchHash: batchHash(calls),
      calls: calls.map((c) => ({ to: c.to, data: c.data, value: c.value.toString() })),
      createdAt: now,
    },
  };
}

function transferLog(token: string, from: string, to: string, value: bigint): Log<bigint, number, false> {
  return {
    address: token as `0x${string}`,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: from as `0x${string}`, to: to as `0x${string}` },
    }) as [Hex, ...Hex[]],
    data: encodeAbiParameters([{ type: 'uint256' }], [value]),
    blockHash: hash32('b'),
    blockNumber: 10n,
    logIndex: 0,
    transactionHash: hash32('t'),
    transactionIndex: 0,
    removed: false,
  };
}

const depositEventsAbi = parseAbi([
  'event RelayErc20Deposit(address from, address token, uint256 amount, bytes32 id)',
  'event RelayNativeDeposit(address from, uint256 amount, bytes32 id)',
]);
/** The Relay depository's deposit event (no field is indexed): what attribution keys an order's payment on. */
function depositLog(
  amount: bigint,
  id: Hex,
  o: { from?: string; native?: boolean; depository?: string } = {},
): Log<bigint, number, false> {
  return {
    ...transferLog(o.depository ?? DEPOSITORY, BUYER, BUYER, 0n),
    topics: encodeEventTopics({
      abi: depositEventsAbi,
      eventName: o.native ? 'RelayNativeDeposit' : 'RelayErc20Deposit',
    }) as [Hex, ...Hex[]],
    data: o.native
      ? encodeAbiParameters(
          [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
          [(o.from ?? BUYER) as Hex, amount, id],
        )
      : encodeAbiParameters(
          [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
          [(o.from ?? BUYER) as Hex, USDG, amount, id],
        ),
  };
}
const goodLogs = (f: Fixture) => [
  transferLog(USDG, BUYER, DEPOSITORY, f.amountIn),
  depositLog(f.amountIn, f.order.relayRequestId as Hex),
  transferLog(USDG, BUYER, FEE_SAFE, f.fee),
];
const ok = (logs: Log<bigint, number, false>[] = []): ReceiptView => ({
  status: 'success',
  logs,
  blockNumber: 10n,
});

const chainReceipts = new Map<string, ReceiptView>();
const chainTxs = new Map<string, TxView>();
let relayState: RelayRequestState = 'pending';
let now = () => Date.now();
const alerts: { key: string; level: string }[] = [];
const issueCalls: { invoiceId: string; idemKey: string }[] = [];
let issueImpl: CardProvider['issue'] = (invoiceId, idemKey) => mockProvider.issue(invoiceId, idemKey);

const original = { ...orderDeps };
const originalSettings = { ...orderSettings };
const originalRelayRefund = { ...relayRefundDeps };
let relayDetail: RelayStatusDetail | null = null;
const SOLVER = '0xf70da97812cb96acdf810712aa562db8dfa3dbef' as const;

beforeAll(async () => {
  await runMigrations(config.DATABASE_URL);
});

beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE payment_claims, payment_hints, audit_log, refunds, receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
  );
  const redis = getRedis();
  const keys = [
    ...(await redis.keys('provider:*')),
    ...(await redis.keys('relay:*')),
    ...(await redis.keys('kestrel:*')),
    ...(await redis.keys('checkout:topup:*')),
    // a landing counts the paid card on the wallet window (r2-money-01): each test starts with empty windows
    ...(await redis.keys('fraud:vel:*')),
  ];
  if (keys.length) await redis.del(...keys);
  chainReceipts.clear();
  chainTxs.clear();
  relayState = 'pending';
  now = () => Date.now();
  alerts.length = 0;
  issueCalls.length = 0;
  issueImpl = (invoiceId, idemKey) => mockProvider.issue(invoiceId, idemKey);
  // chain-shaped: every log carries the hash and position of the transaction it is in
  const stamped = (hash: string, r: ReceiptView): ReceiptView => ({
    ...r,
    logs: r.logs.map((l, i) => ({
      ...l,
      transactionHash: hash as Hex,
      logIndex: i,
      blockNumber: r.blockNumber,
    })),
  });
  orderDeps.receipts = () => ({
    getTransactionReceipt: async ({ hash }) => {
      const r = chainReceipts.get(hash);
      if (!r) throw new Error('TransactionReceiptNotFoundError');
      return stamped(hash, r);
    },
    getTransaction: async ({ hash }) => {
      const t = chainTxs.get(hash);
      if (!t) throw new Error('TransactionNotFoundError');
      return t;
    },
  });
  orderDeps.logs = () => ({
    getBlockNumber: async () => 100n,
    getLogs: async (q) => {
      const addrs = (Array.isArray(q.address) ? q.address : [q.address]).map((a) => a.toLowerCase());
      const t0 = q.topics[0];
      const want = (Array.isArray(t0) ? t0 : [t0]).filter(Boolean).map((t) => (t as string).toLowerCase());
      return [...chainReceipts.entries()].flatMap(([h, r]) =>
        r.status !== 'success'
          ? []
          : stamped(h, r).logs.filter(
              (l) =>
                addrs.includes(l.address.toLowerCase()) &&
                (!want.length || want.includes((l.topics[0] ?? '').toLowerCase())) &&
                q.topics
                  .slice(1)
                  .every((t, i) => !t || (t as string).toLowerCase() === l.topics[i + 1]?.toLowerCase()),
            ),
      );
    },
  });
  orderDeps.relayStatus = async () => relayState;
  // owner refunds are paid from the fee Safe and read on chain (provenOwnerRefundTx)
  orderSettings.feeSafe = () => FEE_SAFE;
  relayDetail = null;
  relayRefundDeps.status = async () => relayDetail;
  relayRefundDeps.solvers = async () => [SOLVER];
  orderDeps.now = () => now();
  orderDeps.alert = async (key, level) => {
    alerts.push({ key, level });
    return false;
  };
  orderDeps.provider = () => ({
    ...mockProvider,
    issue: (invoiceId, idemKey) => {
      issueCalls.push({ invoiceId, idemKey });
      return issueImpl(invoiceId, idemKey);
    },
  });
});

afterAll(async () => {
  Object.assign(orderDeps, original);
  Object.assign(orderSettings, originalSettings);
  Object.assign(relayRefundDeps, originalRelayRefund);
  await closeOrdersQueue();
  await closeDb();
  await closeRedis();
});

async function status(id: string): Promise<OrderStatus | undefined> {
  return (await getOrder(id))?.status;
}

/** Records the order, submits a tx with the given receipt, returns the tx hash. */
async function builtAndSubmitted(f: Fixture, receipt?: ReceiptView): Promise<Hex> {
  await recordBuiltOrder(f.order);
  const tx = hash32(`tx-${f.order.orderId}`);
  if (receipt) chainReceipts.set(tx, receipt);
  await submitTx(f.order.orderId, tx);
  return tx;
}

async function toBridged(f: Fixture): Promise<void> {
  await builtAndSubmitted(f, ok(goodLogs(f)));
  relayState = 'success';
  expect(await advanceOrder(f.order.orderId)).toBe('bridged');
}

/** Mines the order's own payment (deposit event + fee) and lets the worker land it, so its claims exist. */
/** The owners' refund from the fee Safe, mined after the deposit (block 10): USDG transfer(s) in one receipt. */
function ownerRefundTx(
  seed: string,
  transfers: { from?: string; to?: string; value: bigint; token?: string }[],
  o: { block?: bigint; status?: 'success' | 'reverted' } = {},
): Hex {
  const h = hash32(`owner-refund-${seed}`);
  chainReceipts.set(h, {
    status: o.status ?? 'success',
    logs: transfers.map((t) => transferLog(t.token ?? USDG, t.from ?? FEE_SAFE, t.to ?? BUYER, t.value)),
    blockNumber: o.block ?? 20n,
  });
  return h;
}

async function payOnChain(f: Fixture): Promise<void> {
  if (f.order.payWith === 'ETH') {
    await recordBuiltOrder(f.order);
    const [dep, fee] = f.order.calls as [CheckoutOrder['calls'][number], CheckoutOrder['calls'][number]];
    const h1 = hash32(`tx-${f.order.orderId}`);
    const h2 = hash32(`fee-${f.order.orderId}`);
    chainReceipts.set(h1, ok([depositLog(f.amountIn, f.order.relayRequestId as Hex, { native: true })]));
    chainReceipts.set(h2, ok());
    chainTxs.set(h1, { to: dep.to, value: BigInt(dep.value), input: dep.data, from: BUYER, chainId: 4663 });
    chainTxs.set(h2, { to: fee.to, value: BigInt(fee.value), input: fee.data, from: BUYER, chainId: 4663 });
    await submitTx(f.order.orderId, [h1, h2]);
  } else await builtAndSubmitted(f, ok(goodLogs(f)));
  expect(await advanceOrder(f.order.orderId)).toBe('landed');
}

async function forceStatus(id: string, path: OrderStatus[]): Promise<void> {
  for (let i = 1; i < path.length; i++)
    await transition(id, path[i - 1] as OrderStatus, path[i] as OrderStatus, { actor: 'worker' });
}

// ---------- state machine ----------

describe('state machine', () => {
  const all = Object.keys(TRANSITIONS) as OrderStatus[];
  test('every listed move is legal for its actor, every other pair throws', () => {
    for (const from of all)
      for (const to of all) {
        const legal = TRANSITIONS[from].includes(to);
        const actor = from === 'review' ? 'owner' : 'worker';
        const proof = {
          relayRefund: RELAY_REFUND_ONLY.has(`${from}>${to}`),
          attachedPayment: `${from}>${to}` === 'review>landed',
          topupCredited: TOPUP_CREDITED_ONLY.has(`${from}>${to}`),
          latePayment: LATE_PAYMENT_ONLY.has(`${from}>${to}`),
        };
        if (legal) expect(() => assertTransition(from, to, actor, proof)).not.toThrow();
        else expect(() => assertTransition(from, to, actor, proof)).toThrow(IllegalTransition);
      }
  });
  test('terminal states have no exits; an expired order leaves only for review, on a matched late payment', () => {
    for (const s of ['fulfilled', 'refunded', 'unfunded'] as const) expect(TRANSITIONS[s]).toEqual([]);
    expect(TRANSITIONS.expired).toEqual(['review']);
    for (const actor of ['worker', 'owner'] as const) {
      expect(() => assertTransition('expired', 'review', actor)).toThrow('proven on chain');
      expect(() => assertTransition('expired', 'review', actor, { latePayment: true })).not.toThrow();
    }
  });
  test('only the owner leaves review (the worker only to refunded, with a matched Relay refund)', () => {
    for (const to of ['refunded', 'paid', 'fulfilled'] as const) {
      expect(() => assertTransition('review', to, 'worker')).toThrow('owner only');
      expect(() => assertTransition('review', to, 'owner')).not.toThrow();
    }
    expect(() => assertTransition('review', 'refunded', 'worker', { relayRefund: true })).not.toThrow();
    for (const to of ['paid', 'fulfilled'] as const)
      expect(() => assertTransition('review', to, 'worker', { relayRefund: true })).toThrow('owner only');
  });
  test('landed or bridged -> refunded needs a matched Relay refund, whoever asks', () => {
    for (const from of ['landed', 'bridged'] as const) {
      expect(() => assertTransition(from, 'refunded', 'worker')).toThrow('matched Relay refund');
      expect(() => assertTransition(from, 'refunded', 'owner')).toThrow('matched Relay refund');
      expect(() => assertTransition(from, 'refunded', 'worker', { relayRefund: true })).not.toThrow();
    }
  });
  test('every legal move works in the database and writes an audit row', async () => {
    const paths: OrderStatus[][] = [
      ['built', 'landed', 'bridged', 'paid', 'fulfilled'],
      ['built', 'expired'],
      ['built', 'review'],
      ['built', 'landed', 'review'],
      ['built', 'landed', 'bridged', 'review'],
      ['built', 'landed', 'bridged', 'paid', 'review'],
    ];
    for (const path of paths) {
      const f = await makeOrder();
      await recordBuiltOrder(f.order);
      await forceStatus(f.order.orderId, path);
      expect(await status(f.order.orderId)).toBe(path[path.length - 1] as OrderStatus);
      const rows = await getDb().select().from(auditLog).where(eq(auditLog.orderId, f.order.orderId));
      expect(rows.length).toBe(path.length); // 'built' plus one per move
    }
    for (const to of ['refunded', 'paid', 'fulfilled'] as const) {
      const f = await makeOrder();
      await recordBuiltOrder(f.order);
      await transition(f.order.orderId, 'built', 'review', { actor: 'worker', reason: 'test' });
      await transition(f.order.orderId, 'review', to, { actor: 'owner' });
      expect(await status(f.order.orderId)).toBe(to);
    }
    // quoted -> built / expired are legal in the table (quotes are not stored yet)
    expect(() => assertTransition('quoted', 'built', 'api')).not.toThrow();
  });
  test('illegal move throws before touching the row; stale move throws StaleOrder', async () => {
    const f = await makeOrder();
    const row = await recordBuiltOrder(f.order);
    await expect(transition(row.id, 'built', 'fulfilled', { actor: 'worker' })).rejects.toThrow(
      IllegalTransition,
    );
    await expect(transition(row.id, 'review', 'refunded', { actor: 'worker' })).rejects.toThrow(
      IllegalTransition,
    );
    expect((await getOrder(row.id))?.version).toBe(0);
    await transition(row.id, 'built', 'landed', { actor: 'worker' });
    await expect(transition(row.id, 'built', 'expired', { actor: 'worker' })).rejects.toThrow(StaleOrder);
    expect(await status(row.id)).toBe('landed');
    expect((await getOrder(row.id))?.version).toBe(1);
  });
  test('two racing moves from the same state: exactly one wins', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    const results = await Promise.allSettled([
      transition(f.order.orderId, 'built', 'landed', { actor: 'worker' }),
      transition(f.order.orderId, 'built', 'expired', { actor: 'worker' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(StaleOrder);
  });
});

// ---------- repository ----------

describe('recordBuiltOrder', () => {
  test('stores money as bigint and the built op with batch hash and Relay request id', async () => {
    const f = await makeOrder();
    const row = await recordBuiltOrder(f.order);
    expect(row.status).toBe('built');
    expect(row.amountIn).toBe(f.amountIn);
    expect(row.kestrelFeeMicros).toBe(750_000n);
    expect(row.payWith).toBe('USDG');
    const [op] = await getDb().select().from(builtOps).where(eq(builtOps.orderId, row.id));
    expect(op?.hash).toBe(f.order.batchHash);
    expect(op?.relayRequestId).toBe(f.order.relayRequestId.toLowerCase());
    expect(op?.depository).toBe(DEPOSITORY.toLowerCase());
    expect(op?.feeRecipient).toBe(FEE_SAFE.toLowerCase());
    expect(op?.open).toBe(true);
  });
  test('ETH order: wei amounts above int64 range survive (numeric 78,0)', async () => {
    const f = await makeOrder({ payWith: 'ETH' });
    const big = { ...f.order };
    const row = await recordBuiltOrder(big);
    expect(row.payWith).toBe('ETH');
    expect(row.amountIn).toBe(f.amountIn);
    expect(row.ethUsdPrice8).toBe(300_000_000_000n);
    const [op] = await getDb().select().from(builtOps).where(eq(builtOps.orderId, row.id));
    expect(op?.feeAmount).toBe(f.fee);
    await getDb()
      .update(builtOps)
      .set({ amountIn: 10n ** 30n })
      .where(eq(builtOps.orderId, row.id));
    const [after] = await getDb().select().from(builtOps).where(eq(builtOps.orderId, row.id));
    expect(after?.amountIn).toBe(10n ** 30n);
  });
  test('idempotent for the same batch; a different batch for the same order is refused', async () => {
    const f = await makeOrder();
    const a = await recordBuiltOrder(f.order);
    const b = await recordBuiltOrder(f.order);
    expect(b.id).toBe(a.id);
    expect((await getDb().select().from(builtOps)).length).toBe(1);
    await expect(recordBuiltOrder({ ...f.order, batchHash: hash32('another batch') })).rejects.toThrow(
      'already has a payment',
    );
  });
  test('the database refuses a second open payment for one order', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    const insert = getDb()
      .insert(builtOps)
      .values({
        orderId: f.order.orderId,
        hash: hash32('second'),
        relayRequestId: f.order.relayRequestId,
        amountIn: 1n,
        depository: DEPOSITORY,
        feeRecipient: FEE_SAFE,
        feeAmount: 1n,
        calls: [],
      });
    await expect(insert.execute()).rejects.toThrow();
  });
  test('a batch whose approve, deposit or fee does not match the order is refused', async () => {
    const f = await makeOrder();
    await expect(recordBuiltOrder({ ...f.order, amountIn: '1' })).rejects.toThrow('does not match');
    await expect(recordBuiltOrder({ ...f.order, kestrelFeeMicros: '1' })).rejects.toThrow(
      'fee does not match',
    );
    const e = await makeOrder({ payWith: 'ETH' });
    await expect(recordBuiltOrder({ ...e.order, amountIn: '1' })).rejects.toThrow('does not match');
    await expect(recordBuiltOrder({ ...e.order, total: '1' })).rejects.toThrow('fee does not match');
  });
});

describe('submitTx (POST /v1/checkout/:id/submitted)', () => {
  test('validates, is idempotent, and never refuses a later hash (hints, r1b-money-02)', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    await expect(submitTx(f.order.orderId, '0x1234')).rejects.toThrow(AppError);
    const tx = hash32('a');
    expect(await submitTx(f.order.orderId, tx)).toMatchObject({ duplicate: false, stored: true });
    expect(await submitTx(f.order.orderId, tx)).toMatchObject({ duplicate: true, stored: false });
    // a second, different hash is just another place to look
    expect(await submitTx(f.order.orderId, hash32('b'))).toMatchObject({ duplicate: false, stored: true });
  });
  test('one or two hashes per post, any asset; at most PAYMENT_HINTS_MAX kept, the oldest dropped', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    await expect(submitTx(f.order.orderId, [hash32('1'), hash32('2'), hash32('3')])).rejects.toThrow(
      AppError,
    );
    await expect(submitTx(f.order.orderId, [hash32('1'), hash32('1')])).rejects.toThrow(AppError);
    expect((await submitTx(f.order.orderId, [hash32('1'), hash32('2')])).duplicate).toBe(false);
    const e = await makeOrder({ payWith: 'ETH' });
    await recordBuiltOrder(e.order);
    expect((await submitTx(e.order.orderId, hash32('e1'))).stored).toBe(true);
    expect((await submitTx(e.order.orderId, [hash32('e1'), hash32('e2')])).stored).toBe(true);
    expect((await submitTx(e.order.orderId, [hash32('e2'), hash32('e1')])).duplicate).toBe(true);
    for (let i = 0; i < 8; i++) await submitTx(f.order.orderId, hash32(`junk${i}`));
    const kept = await liveHints({ orderId: f.order.orderId });
    expect(kept.length).toBe(config.PAYMENT_HINTS_MAX);
    expect(kept.map((h) => h.txHash)).toContain(hash32('junk7'));
  });
  test('the same hash may be reported for two orders: claims, not hints, decide who it pays', async () => {
    const f1 = await makeOrder();
    const f2 = await makeOrder();
    await recordBuiltOrder(f1.order);
    await recordBuiltOrder(f2.order);
    expect((await submitTx(f1.order.orderId, hash32('same'))).stored).toBe(true);
    expect((await submitTx(f2.order.orderId, hash32('same'))).stored).toBe(true);
  });
  test('posts past the per-minute budget are accepted but not stored; an order not waiting stores nothing', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    const results = [];
    for (let i = 0; i < config.PAYMENT_HINTS_PER_MIN + 3; i++)
      results.push(await submitTx(f.order.orderId, hash32(`flood${i}`)));
    expect(results.filter((r) => r.stored).length).toBe(config.PAYMENT_HINTS_PER_MIN);
    const g = await makeOrder();
    await recordBuiltOrder(g.order);
    await forceStatus(g.order.orderId, ['built', 'landed']);
    expect((await submitTx(g.order.orderId, hash32('late'))).stored).toBe(false);
    // an expired order takes one: its payment may have been mined late (late.ts)
    const h = await makeOrder();
    await recordBuiltOrder(h.order);
    await forceStatus(h.order.orderId, ['built', 'expired']);
    expect((await submitTx(h.order.orderId, hash32('late'))).stored).toBe(true);
  });
  test('unknown order is NOT_FOUND', async () => {
    await expect(submitTx(`ord_${'0'.repeat(32)}`, hash32('x'))).rejects.toThrow('not found');
  });
});

// ---------- landed check ----------

describe('landed check (USDG)', () => {
  const base = {
    usdg: USDG,
    buyer: BUYER,
    depository: DEPOSITORY,
    amountIn: 52_330_000n,
    feeRecipient: FEE_SAFE,
    feeAmount: 750_000n,
    allowedDepositories: config.RELAY_ALLOWED_TARGETS,
  };
  const r = (logs: Log<bigint, number, false>[], s: 'success' | 'reverted' = 'success') => ({
    status: s,
    logs,
    blockNumber: 7n,
  });
  const dep = (v = base.amountIn, to: string = DEPOSITORY, from: string = BUYER, token: string = USDG) =>
    transferLog(token, from, to, v);
  const fee = (v = base.feeAmount, to: string = FEE_SAFE) => transferLog(USDG, BUYER, to, v);

  test('exact deposit and exact fee: landed', () => {
    expect(checkLanded(r([dep(), fee()]), base)).toEqual({ landed: true, blockNumber: 7n });
  });
  test('reverted tx refuses', () => {
    expect(checkLanded(r([dep(), fee()], 'reverted'), base)).toEqual({ landed: false, reason: 'reverted' });
  });
  test('wrong amount refuses (less and more)', () => {
    expect(checkLanded(r([dep(base.amountIn - 1n), fee()]), base)).toMatchObject({
      reason: 'deposit_amount_mismatch',
    });
    expect(checkLanded(r([dep(base.amountIn + 1n), fee()]), base)).toMatchObject({
      reason: 'deposit_amount_mismatch',
    });
  });
  test('wrong recipient refuses', () => {
    expect(checkLanded(r([dep(base.amountIn, OTHER), fee()]), base)).toMatchObject({
      reason: 'no_deposit_transfer',
    });
  });
  test('transfer from someone else, or of another token, refuses', () => {
    expect(checkLanded(r([dep(base.amountIn, DEPOSITORY, OTHER), fee()]), base)).toMatchObject({
      reason: 'no_deposit_transfer',
    });
    expect(checkLanded(r([dep(base.amountIn, DEPOSITORY, BUYER, OTHER), fee()]), base)).toMatchObject({
      reason: 'no_deposit_transfer',
    });
  });
  test('missing fee refuses; wrong fee amount or fee recipient refuses', () => {
    expect(checkLanded(r([dep()]), base)).toMatchObject({ reason: 'no_fee_transfer' });
    expect(checkLanded(r([dep(), fee(1n)]), base)).toMatchObject({ reason: 'fee_amount_mismatch' });
    expect(checkLanded(r([dep(), fee(base.feeAmount, OTHER)]), base)).toMatchObject({
      reason: 'no_fee_transfer',
    });
  });
  test('a depository outside the allow list refuses', () => {
    expect(checkLanded(r([dep(base.amountIn, OTHER), fee()]), { ...base, depository: OTHER })).toMatchObject({
      reason: 'depository_not_allowed',
    });
  });
});

describe('landed check (ETH)', () => {
  const depData = encodeFunctionData({
    abi: depositoryAbi,
    functionName: 'depositNative',
    args: [BUYER, hash32('req')],
  });
  const x = {
    buyer: BUYER,
    chainId: 4663,
    deposit: { to: DEPOSITORY, value: 1000n, data: depData },
    fee: { to: FEE_SAFE, value: 10n, data: '0x' as Hex },
    allowedDepositories: config.RELAY_ALLOWED_TARGETS,
  };
  const t = (to: string, value: bigint, input: Hex, from: string = BUYER, chainId = 4663) => ({
    tx: { to: to as `0x${string}`, value, input, from: from as `0x${string}`, chainId },
    receipt: ok(),
  });
  const depTx = t(DEPOSITORY, 1000n, depData);
  const feeTx = t(FEE_SAFE, 10n, '0x');
  test('both txs match exactly, in either order: landed', () => {
    expect(checkNativeLanded([depTx, feeTx], x).landed).toBe(true);
    expect(checkNativeLanded([feeTx, depTx], x).landed).toBe(true);
  });
  test('wrong deposit value, input or target refuses', () => {
    expect(checkNativeLanded([t(DEPOSITORY, 999n, depData), feeTx], x)).toMatchObject({
      reason: 'deposit_tx_mismatch',
    });
    expect(checkNativeLanded([t(DEPOSITORY, 1000n, '0x'), feeTx], x)).toMatchObject({
      reason: 'deposit_tx_mismatch',
    });
    expect(checkNativeLanded([t(OTHER, 1000n, depData), feeTx], x)).toMatchObject({
      reason: 'deposit_tx_mismatch',
    });
  });
  test('missing or wrong fee tx refuses', () => {
    expect(checkNativeLanded([depTx], x)).toMatchObject({ reason: 'fee_tx_mismatch' });
    expect(checkNativeLanded([depTx, t(FEE_SAFE, 9n, '0x')], x)).toMatchObject({ reason: 'fee_tx_mismatch' });
    expect(checkNativeLanded([depTx, t(OTHER, 10n, '0x')], x)).toMatchObject({ reason: 'fee_tx_mismatch' });
  });
  test('reverted, other sender or other chain refuses', () => {
    expect(
      checkNativeLanded([{ ...depTx, receipt: { ...ok(), status: 'reverted' } }, feeTx], x),
    ).toMatchObject({
      reason: 'reverted',
    });
    expect(checkNativeLanded([t(DEPOSITORY, 1000n, depData, OTHER), feeTx], x)).toMatchObject({
      reason: 'wrong_sender',
    });
    expect(checkNativeLanded([t(DEPOSITORY, 1000n, depData, BUYER, 1), feeTx], x)).toMatchObject({
      reason: 'wrong_chain',
    });
  });
});

// ---------- worker steps ----------

describe('advance: built', () => {
  test('USDG happy path to fulfilled: card stored, ledger balanced in USD, built op closed', async () => {
    const f = await makeOrder();
    await toBridged(f);
    await mockControl.markPaid(f.order.invoiceId);
    expect(await advanceOrder(f.order.orderId)).toBe('fulfilled');
    const [card] = await getDb().select().from(cards).where(eq(cards.orderId, f.order.orderId));
    expect(card?.status).toBe('pending');
    expect(issueCalls).toEqual([{ invoiceId: f.order.invoiceId, idemKey: f.order.orderId }]);
    const ledger = await getDb()
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.orderId, f.order.orderId));
    const sum = (k: 'debit' | 'credit') => ledger.reduce((a, e) => a + e[k], 0n);
    expect(sum('debit')).toBe(sum('credit'));
    expect(ledger.find((e) => e.account === 'fee_safe')?.debit).toBe(750_000n);
    const [op] = await getDb().select().from(builtOps).where(eq(builtOps.orderId, f.order.orderId));
    expect(op?.open).toBe(false);
    expect(op?.txState).toBe('landed');
  });
  test('ETH: the native deposit event plus the exact fee transaction land the order; ledger keeps wei', async () => {
    const e = await makeOrder({ payWith: 'ETH' });
    await recordBuiltOrder(e.order);
    const [dep, fee] = e.order.calls as [CheckoutOrder['calls'][number], CheckoutOrder['calls'][number]];
    const h1 = hash32('eth-dep');
    const h2 = hash32('eth-fee');
    chainReceipts.set(h1, ok([depositLog(e.amountIn, e.order.relayRequestId as Hex, { native: true })]));
    chainReceipts.set(h2, ok());
    chainTxs.set(h1, { to: dep.to, value: BigInt(dep.value), input: dep.data, from: BUYER, chainId: 4663 });
    await submitTx(e.order.orderId, [h2, h1]);
    expect(await advanceOrder(e.order.orderId)).toBe('built'); // fee tx not readable yet
    chainTxs.set(h2, { to: fee.to, value: BigInt(fee.value), input: fee.data, from: BUYER, chainId: 4663 });
    expect(await advanceOrder(e.order.orderId)).toBe('landed');
    const ledger = await getDb()
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.orderId, e.order.orderId));
    const deposit = ledger.find((l) => l.account === 'relay_in_flight');
    expect(deposit?.asset).toBe('ETH');
    expect(deposit?.assetAmt).toBe(e.amountIn);
    expect(deposit?.debit).toBe(52_330_000n);
    const claims = await claimsForOrder(e.order.orderId);
    expect(claims.map((c) => [c.kind, c.txHash, c.logIndex]).sort()).toEqual([
      ['deposit', h1, 0],
      ['fee', h2, -1],
    ]);
  });
  test('ETH: a fee tx with the wrong value does not land; the order stays built', async () => {
    const e = await makeOrder({ payWith: 'ETH' });
    await recordBuiltOrder(e.order);
    const [dep, fee] = e.order.calls as [CheckoutOrder['calls'][number], CheckoutOrder['calls'][number]];
    const h1 = hash32('d');
    const h2 = hash32('f');
    chainReceipts.set(h1, ok([depositLog(e.amountIn, e.order.relayRequestId as Hex, { native: true })]));
    chainReceipts.set(h2, ok());
    chainTxs.set(h1, { to: dep.to, value: BigInt(dep.value), input: dep.data, from: BUYER, chainId: 4663 });
    chainTxs.set(h2, { to: fee.to, value: 1n, input: '0x', from: BUYER, chainId: 4663 });
    await submitTx(e.order.orderId, [h1, h2]);
    expect(await advanceOrder(e.order.orderId)).toBe('built');
    expect(await claimsForOrder(e.order.orderId)).toEqual([]);
  });
  test('USDG sent one by one: the deposit and the lone fee transfer land together', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    const [toDep, depEvent, fee] = goodLogs(f) as Log<bigint, number, false>[];
    chainReceipts.set(
      hash32('dep'),
      ok([toDep as Log<bigint, number, false>, depEvent as Log<bigint, number, false>]),
    );
    chainReceipts.set(hash32('fee'), ok([fee as Log<bigint, number, false>]));
    await submitTx(f.order.orderId, [hash32('dep'), hash32('fee')]);
    expect(await advanceOrder(f.order.orderId)).toBe('landed');
  });
  test('USDG sent one by one: only the deposit, or a reverted fee tx, does not land', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    const [toDep, depEvent] = goodLogs(f) as Log<bigint, number, false>[];
    chainReceipts.set(
      hash32('dep2'),
      ok([toDep as Log<bigint, number, false>, depEvent as Log<bigint, number, false>]),
    );
    chainReceipts.set(hash32('fee2'), { status: 'reverted', logs: [], blockNumber: 11n });
    await submitTx(f.order.orderId, [hash32('dep2'), hash32('fee2')]);
    expect(await advanceOrder(f.order.orderId)).toBe('built');
    expect(await claimsForOrder(f.order.orderId)).toEqual([]);
  });
  test('no receipt yet: stays built', async () => {
    const f = await makeOrder();
    await builtAndSubmitted(f);
    expect(await advanceOrder(f.order.orderId)).toBe('built');
  });
  for (const [name, logs] of [
    [
      'wrong amount',
      (f: Fixture) => [
        transferLog(USDG, BUYER, DEPOSITORY, f.amountIn - 1n),
        depositLog(f.amountIn - 1n, f.order.relayRequestId as Hex),
        transferLog(USDG, BUYER, FEE_SAFE, f.fee),
      ],
    ],
    [
      'another order id',
      (f: Fixture) => [
        transferLog(USDG, BUYER, DEPOSITORY, f.amountIn),
        depositLog(f.amountIn, hash32('someone else')),
        transferLog(USDG, BUYER, FEE_SAFE, f.fee),
      ],
    ],
    [
      'another depositor',
      (f: Fixture) => [
        transferLog(USDG, OTHER, DEPOSITORY, f.amountIn),
        depositLog(f.amountIn, f.order.relayRequestId as Hex, { from: OTHER }),
        transferLog(USDG, BUYER, FEE_SAFE, f.fee),
      ],
    ],
    [
      'a Transfer to the depository but no deposit event',
      (f: Fixture) => [
        transferLog(USDG, BUYER, DEPOSITORY, f.amountIn),
        transferLog(USDG, BUYER, FEE_SAFE, f.fee),
      ],
    ],
    ['missing fee', (f: Fixture) => (goodLogs(f) as Log<bigint, number, false>[]).slice(0, 2)],
  ] as const) {
    test(`${name}: does not land, stays built, the buyer may report again`, async () => {
      const f = await makeOrder();
      await builtAndSubmitted(f, ok(logs(f) as Log<bigint, number, false>[]));
      expect(await advanceOrder(f.order.orderId)).toBe('built');
      expect(await claimsForOrder(f.order.orderId)).toEqual([]);
      expect((await submitTx(f.order.orderId, hash32('retry'))).stored).toBe(true);
    });
  }
  test('reverted: stays built, then expires at invoice expiry (past the tail)', async () => {
    const f = await makeOrder();
    await builtAndSubmitted(f, { status: 'reverted', logs: [], blockNumber: 1n });
    expect(await advanceOrder(f.order.orderId)).toBe('built');
    now = () => f.order.invoiceExpiresAt + 1;
    expect(await advanceOrder(f.order.orderId)).toBe('expired');
  });
  test('nothing submitted and the invoice expired: expired', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    expect(await advanceOrder(f.order.orderId)).toBe('built');
    now = () => f.order.invoiceExpiresAt + 1;
    expect(await advanceOrder(f.order.orderId)).toBe('expired');
  });
  test('invoice paid with no landed payment of ours: review past the tail, not expired', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    await mockControl.markPaid(f.order.invoiceId);
    now = () => f.order.invoiceExpiresAt + 1;
    expect(await advanceOrder(f.order.orderId)).toBe('built');
    now = () => f.order.invoiceExpiresAt + (orderSettings.stuckSec + 1) * 1000;
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    expect((await getOrder(f.order.orderId))?.reviewReason).toBe('paid_without_landed_payment');
  });
  test('payment lands after the invoice expired: review with a critical alert', async () => {
    const f = await makeOrder();
    await builtAndSubmitted(f, ok(goodLogs(f)));
    now = () => f.order.invoiceExpiresAt + 1;
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    const row = await getOrder(f.order.orderId);
    expect(row?.reviewReason).toBe('landed_after_expiry');
    expect(row?.landedAt).not.toBeNull();
    expect(row?.supportId).toMatch(/^sup_/);
    expect(alerts).toContainEqual({
      key: `order-review:${f.order.orderId}:landed_after_expiry`,
      level: 'critical',
    });
  });
  test('a reported hash never mined is dead after PAYMENT_HINT_DEAD_SEC: the order expires (junk never holds it)', async () => {
    const f = await makeOrder();
    await builtAndSubmitted(f);
    expect(await advanceOrder(f.order.orderId)).toBe('built'); // fresh hint: still waiting on it
    now = () => f.order.invoiceExpiresAt + 1;
    expect(await advanceOrder(f.order.orderId)).toBe('expired');
  });
  test('a fresh hint at expiry holds the order through the tail, then it expires', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    now = () => f.order.invoiceExpiresAt - 1000;
    await submitTx(f.order.orderId, hash32('late-hint'));
    now = () => f.order.invoiceExpiresAt + 1;
    expect(await advanceOrder(f.order.orderId)).toBe('built');
    now = () => f.order.invoiceExpiresAt + (orderSettings.stuckSec + 1) * 1000;
    expect(await advanceOrder(f.order.orderId)).toBe('expired');
  });
  test('nobody reported the payment: past the grace time the worker finds it by its deposit id', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    chainReceipts.set(hash32('unreported'), ok(goodLogs(f)));
    expect(await advanceOrder(f.order.orderId)).toBe('built'); // inside the grace time: hints only
    now = () => Date.now() + (config.PAYMENT_SCAN_GRACE_SEC + 1) * 1000;
    expect(await advanceOrder(f.order.orderId)).toBe('landed');
    const [audit] = await getDb()
      .select()
      .from(auditLog)
      .where(eq(auditLog.orderId, f.order.orderId))
      .orderBy(sql`${auditLog.id} desc`)
      .limit(1);
    expect((audit?.detail as { source?: string } | undefined)?.source).toBe('logs');
  });
});

describe('advance: landed (Relay)', () => {
  async function landed(): Promise<Fixture> {
    const f = await makeOrder();
    await builtAndSubmitted(f, ok(goodLogs(f)));
    expect(await advanceOrder(f.order.orderId)).toBe('landed');
    return f;
  }
  test('pending or unreadable inside the grace time stays landed', async () => {
    const f = await landed();
    relayState = 'pending';
    expect(await advanceOrder(f.order.orderId)).toBe('landed');
    relayState = 'unknown';
    expect(await advanceOrder(f.order.orderId)).toBe('landed');
  });
  test('success: bridged', async () => {
    const f = await landed();
    relayState = 'success';
    expect(await advanceOrder(f.order.orderId)).toBe('bridged');
  });
  for (const [state, reason] of [
    ['refund', 'relay_refund'],
    ['failure', 'relay_failure'],
  ] as const)
    test(`${state}: review`, async () => {
      const f = await landed();
      relayState = state;
      expect(await advanceOrder(f.order.orderId)).toBe('review');
      expect((await getOrder(f.order.orderId))?.reviewReason).toBe(reason);
      expect(alerts.some((a) => a.level === 'critical')).toBe(true);
    });
  test('stuck past 30 minutes: review with support id and critical alert', async () => {
    const f = await landed();
    now = () => Date.now() + (orderSettings.stuckSec + 5) * 1000;
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    const row = await getOrder(f.order.orderId);
    expect(row?.reviewReason).toBe('relay_stuck');
    expect(row?.supportId).toMatch(/^sup_/);
    expect(alerts).toContainEqual({ key: `order-review:${f.order.orderId}:relay_stuck`, level: 'critical' });
  });
});

describe('advance: bridged (Provider invoice)', () => {
  test('open invoice stays bridged; failed invoice goes to review', async () => {
    const f = await makeOrder();
    await toBridged(f);
    expect(await advanceOrder(f.order.orderId)).toBe('bridged');
    await mockControl.failInvoice(f.order.invoiceId);
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    expect((await getOrder(f.order.orderId))?.reviewReason).toBe('invoice_failed_after_bridge');
  });
  test('invoice expired after the bridge: review', async () => {
    const f = await makeOrder();
    await toBridged(f);
    orderDeps.provider = () => ({ ...mockProvider, invoiceState: async () => 'expired' });
    expect(await advanceOrder(f.order.orderId)).toBe('review');
  });
  test('invoice still open long after the bridge: review', async () => {
    const f = await makeOrder();
    await toBridged(f);
    now = () => Date.now() + (orderSettings.stuckSec + 5) * 1000;
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    expect((await getOrder(f.order.orderId))?.reviewReason).toBe('invoice_unpaid_after_bridge');
  });
});

describe('advance: paid (issue)', () => {
  async function paid(): Promise<Fixture> {
    const f = await makeOrder();
    await toBridged(f);
    await mockControl.markPaid(f.order.invoiceId);
    return f;
  }
  test('issue is idempotent: replays after fulfilled never call the Provider again', async () => {
    const f = await paid();
    expect(await advanceOrder(f.order.orderId)).toBe('fulfilled');
    expect(await advanceOrder(f.order.orderId)).toBe('fulfilled');
    expect(issueCalls.length).toBe(1);
    expect((await getDb().select().from(cards)).length).toBe(1);
  });
  test('an unknown outcome is retried once with the same idem key, then fulfilled', async () => {
    const f = await paid();
    let n = 0;
    issueImpl = async (inv, key) => {
      if (n++ === 0) throw new ProviderError('unknown', 'unavailable');
      return mockProvider.issue(inv, key);
    };
    expect(await advanceOrder(f.order.orderId)).toBe('paid');
    expect(await advanceOrder(f.order.orderId)).toBe('fulfilled');
    expect(issueCalls.map((c) => c.idemKey)).toEqual([f.order.orderId, f.order.orderId]);
    expect((await getOrder(f.order.orderId))?.issueAttempts).toBe(2);
  });
  test('two unknown outcomes: review, and never a third call', async () => {
    const f = await paid();
    issueImpl = async () => {
      throw new ProviderError('unknown', 'unavailable');
    };
    expect(await advanceOrder(f.order.orderId)).toBe('paid');
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    expect(issueCalls.length).toBe(2);
    expect((await getOrder(f.order.orderId))?.reviewReason).toBe('provider_issue_failed');
  });
  test('Provider rejects after payment: review at once', async () => {
    const f = await paid();
    issueImpl = async () => {
      throw new ProviderError('rejected', 'validation', 'CARD_LIMIT');
    };
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    expect(issueCalls.length).toBe(1);
    expect((await getOrder(f.order.orderId))?.reviewReason).toBe('provider_rejected_issue');
  });
  test('a two-step card the Provider is still making stays paid, with no card and no attempt used, until it exists', async () => {
    const f = await paid();
    await getDb().update(orders).set({ topupRequired: true }).where(eq(orders.id, f.order.orderId));
    let made = false;
    issueImpl = async (inv, key) => {
      if (!made) throw new ProviderError('not_sent', 'unavailable', 'NOT_ISSUED_YET');
      return mockProvider.issue(inv, key);
    };
    // more looks than the two attempts an order has
    for (let i = 0; i < 4; i++) expect(await advanceOrder(f.order.orderId)).toBe('paid');
    expect((await getOrder(f.order.orderId))?.issueAttempts).toBe(0);
    expect((await getDb().select().from(cards)).length).toBe(0);
    made = true;
    expect(await advanceOrder(f.order.orderId)).toBe('issued');
    expect((await getDb().select().from(cards)).length).toBe(1);
  });
  test('a two-step card whose making fails after payment goes to review, never to issued', async () => {
    const f = await paid();
    await getDb().update(orders).set({ topupRequired: true }).where(eq(orders.id, f.order.orderId));
    issueImpl = async () => {
      throw new ProviderError('not_sent', 'unavailable', 'NOT_ISSUED_YET');
    };
    expect(await advanceOrder(f.order.orderId)).toBe('paid');
    issueImpl = async () => {
      throw new ProviderError('rejected', 'validation', 'ISSUE_FAILED');
    };
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    expect((await getDb().select().from(cards)).length).toBe(0);
  });
  test('a call that never left (not_sent) does not use up an attempt', async () => {
    const f = await paid();
    issueImpl = async () => {
      throw new ProviderError('not_sent', 'writes_off');
    };
    expect(await advanceOrder(f.order.orderId)).toBe('paid');
    expect(await advanceOrder(f.order.orderId)).toBe('paid');
    expect((await getOrder(f.order.orderId))?.issueAttempts).toBe(0);
  });
  test('two runners at once: one lock, one issue call', async () => {
    const f = await paid();
    const results = await Promise.all([advanceOrder(f.order.orderId), advanceOrder(f.order.orderId)]);
    expect(results).toContain('fulfilled');
    expect(issueCalls.length).toBe(1);
  });
});

// ---------- Provider events consumer ----------

describe('provider events consumer', () => {
  const push = (e: Record<string, unknown>) => getRedis().rpush(EVENTS_LIST, JSON.stringify(e));
  test('stores each event once and drives the order from the Provider state', async () => {
    const f = await makeOrder();
    await toBridged(f);
    await mockControl.markPaid(f.order.invoiceId);
    const event = {
      eventId: 'evt_1',
      type: 'invoice.paid',
      cardId: null,
      invoiceId: f.order.invoiceId,
      hash: 'h1',
      at: 1,
    };
    await push(event);
    await push(event);
    expect(await drainProviderEvents()).toBe(2);
    const stored = await getDb().select().from(providerEvents);
    expect(stored.length).toBe(1);
    expect(stored[0]?.orderId).toBe(f.order.orderId);
    expect(stored[0]?.processedAt).not.toBeNull();
    expect(await status(f.order.orderId)).toBe('fulfilled');
    expect(await getRedis().llen(EVENTS_LIST)).toBe(0);
  });
  test('a card event syncs status and last 4 from the Provider (not from the event)', async () => {
    const f = await makeOrder();
    await toBridged(f);
    await mockControl.markPaid(f.order.invoiceId);
    await advanceOrder(f.order.orderId);
    const [card] = await getDb().select().from(cards);
    await mockControl.deliver(card?.providerCardId as string, '4821');
    await push({
      eventId: 'evt_2',
      type: 'card.delivered',
      cardId: card?.providerCardId,
      invoiceId: null,
      hash: 'h2',
      at: 2,
    });
    await drainProviderEvents();
    const [after] = await getDb().select().from(cards);
    expect(after?.status).toBe('delivered');
    expect(after?.last4).toBe('4821');
    expect(after?.deliveredAt).not.toBeNull();
  });
  test('an unparseable entry goes to the dead list; an event for no order is still stored', async () => {
    await getRedis().rpush(EVENTS_LIST, 'not json');
    await push({
      eventId: 'evt_3',
      type: 'card.delivered',
      cardId: 'card_x',
      invoiceId: null,
      hash: 'h3',
      at: 3,
    });
    await drainProviderEvents();
    expect(await getRedis().llen('provider:events:dead')).toBe(1);
    expect((await getDb().select().from(providerEvents)).length).toBe(1);
  });
  test('a failure leaves the event queued for the next run', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    await forceStatus(f.order.orderId, ['built', 'landed']);
    orderDeps.relayStatus = async () => {
      throw new Error('relay down');
    };
    await push({
      eventId: 'evt_4',
      type: 'x.y',
      cardId: null,
      invoiceId: f.order.invoiceId,
      hash: 'h4',
      at: 4,
    });
    expect(await drainProviderEvents()).toBe(0);
    expect(await getRedis().llen(EVENTS_LIST)).toBe(1);
    expect(await getRedis().llen('provider:events:processing')).toBe(0);
  });
});

// ---------- top-ups, receipts hook ----------

describe('top-up status poller', () => {
  const topup = (id: string, createdAt = Date.now()): Topup => ({
    topupId: id,
    buyer: BUYER,
    originChainId: 8453,
    token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    usdgMicros: '20000000',
    amountIn: '20050000',
    decimals: 6,
    relayRequestId: hash32(id),
    batchHash: hash32(`b${id}`),
    calls: [],
    createdAt,
  });
  const id = `top_${'a'.repeat(32)}`;
  test('records the Relay state beside the top-up; terminal states stop polling', async () => {
    await getRedis().set(`checkout:topup:${id}`, JSON.stringify(topup(id)));
    relayState = 'pending';
    expect(await pollTopups()).toBe(1);
    expect((await getTopupStatus(id))?.state).toBe('pending');
    // not due again until its next check time (backoff per top-up)
    expect(await pollTopups()).toBe(0);
    const t0 = Date.now();
    now = () => t0 + 31_000;
    relayState = 'success';
    expect(await pollTopups()).toBe(1);
    expect((await getTopupStatus(id))?.state).toBe('success');
    now = () => t0 + 600_000;
    relayState = 'failure';
    expect(await pollTopups()).toBe(0);
    expect((await getTopupStatus(id))?.state).toBe('success');
  });
  test('a deposit seen but stuck past 30 minutes raises a critical alert', async () => {
    const t = topup(id);
    relayState = 'pending';
    await pollTopup(t);
    now = () => Date.now() + (orderSettings.stuckSec + 5) * 1000;
    expect((await pollTopup(t)).state).toBe('stuck');
    expect(alerts).toContainEqual({ key: `topup-stuck:${id}`, level: 'critical' });
  });
  test('a top-up nobody paid is abandoned after a while', async () => {
    relayState = 'waiting';
    expect((await pollTopup(topup(id, Date.now() - ABANDON_AFTER_MS - 1))).state).toBe('abandoned');
  });
});

describe('CheckoutReceipt hook', () => {
  test('stores once and links to the order by Relay request id', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    const r = {
      orderHash: hash32('oh'),
      relayRequestId: f.order.relayRequestId,
      amountIn: f.amountIn,
      fee: f.fee,
      txHash: hash32('rt'),
      logIndex: 3,
      block: 99n,
    };
    expect(await recordCheckoutReceipt(r)).toEqual({ stored: true, orderId: f.order.orderId });
    expect((await recordCheckoutReceipt(r)).stored).toBe(false);
    expect((await getDb().select().from(receiptsTable)).length).toBe(1);
  });
});

// ---------- BullMQ worker ----------

describe('worker', () => {
  test('an advance job on kestrel:money moves a submitted order to landed', async () => {
    const f = await makeOrder();
    await builtAndSubmitted(f, ok(goodLogs(f)));
    const w = await startOrderWorker({ concurrency: 1 });
    try {
      await enqueueAdvance(f.order.orderId);
      const deadline = Date.now() + 10_000;
      while ((await status(f.order.orderId)) !== 'landed' && Date.now() < deadline) await Bun.sleep(50);
      expect(await status(f.order.orderId)).toBe('landed');
      const keys = await getRedis().keys(`${ORDERS_PREFIX}:${MONEY_QUEUE}:*`);
      expect(keys.length).toBeGreaterThan(0);
      const repeat = (q: string) => getRedis().zrange(`${ORDERS_PREFIX}:${q}:repeat`, '0', '-1');
      expect((await repeat(MONEY_QUEUE)).sort()).toEqual([
        'money-provider-events',
        'money-sweep',
        'settlement-forget-emails',
        'settlement-late-payments',
        'settlement-reconcile',
        'settlement-relay-refunds',
      ]);
      expect(await repeat('webhooks')).toEqual(['webhooks-sweep']);
      expect(await repeat('topups')).toEqual(['topups-poll']);
      expect(await repeat('orders')).toEqual([]);
    } finally {
      await w.close();
    }
  });
});

// ---------- review exit: owner refund ----------

describe('owner refund', () => {
  async function inReview(payWith: 'USDG' | 'ETH' = 'USDG'): Promise<Fixture> {
    const f = await makeOrder({ payWith });
    await payOnChain(f);
    relayState = 'failure';
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    return f;
  }
  test('plan: exact USDG amount to the buyer and an unsigned Safe transfer; hash only with a nonce', async () => {
    const f = await inReview();
    const row = await getOrder(f.order.orderId);
    if (!row) throw new Error('missing');
    const ev = await refundEvidence(row.id);
    const plan = refundPlan(row, { usdg: USDG, chainId: 4663, safe: FEE_SAFE, nonce: 3n }, ev);
    expect(BigInt(plan.amountMicros)).toBe(f.amountIn + f.fee);
    expect(plan.buyer.toLowerCase()).toBe(BUYER);
    expect(plan.safeTx.to.toLowerCase()).toBe(USDG.toLowerCase());
    const decoded = decodeFunctionData({ abi: erc20Abi, data: plan.safeTx.data });
    expect(decoded.functionName).toBe('transfer');
    expect(decoded.args).toEqual([plan.buyer, f.amountIn + f.fee]);
    expect(plan.safeTxHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(
      refundPlan(row, { usdg: USDG, chainId: 4663, safe: FEE_SAFE, nonce: null }, ev).safeTxHash,
    ).toBeNull();
    expect(
      BigInt(
        refundPlan(row, { usdg: USDG, chainId: 4663, safe: null, nonce: null, feeToo: false }, ev)
          .amountMicros,
      ),
    ).toBe(f.amountIn);
  });
  test('an ETH order is refunded in USDG at its USD value, never in ETH', async () => {
    const f = await inReview('ETH');
    const row = await getOrder(f.order.orderId);
    if (!row) throw new Error('missing');
    const plan = refundPlan(
      row,
      { usdg: USDG, chainId: 4663, safe: FEE_SAFE, nonce: 0n },
      await refundEvidence(row.id),
    );
    expect(plan.amountMicros).toBe(f.order.totalMicros);
    expect(plan.paidWith).toBe('ETH');
    expect(plan.safeTx.to.toLowerCase()).toBe(USDG.toLowerCase());
  });
  test('recording: wrong amount and non-review orders refused; the right one closes review once', async () => {
    const f = await inReview();
    const id = f.order.orderId;
    await expect(recordOwnerRefund(id, { txHash: hash32('r'), amount: 1n, reason: 'x' })).rejects.toThrow(
      'Refund amount',
    );
    const r = ownerRefundTx('r', [{ value: f.amountIn + f.fee }]);
    await recordOwnerRefund(id, { txHash: r, amount: f.amountIn + f.fee, reason: 'relay failure' });
    expect(await status(id)).toBe('refunded');
    expect((await getDb().select().from(refunds)).length).toBe(1);
    await expect(
      recordOwnerRefund(id, {
        txHash: ownerRefundTx('r2', [{ value: f.amountIn }]),
        amount: f.amountIn,
        reason: 'again',
      }),
    ).rejects.toThrow('not review');
    const audit = await getDb().select().from(auditLog).where(eq(auditLog.orderId, id));
    expect(audit.some((a) => a.actor === 'owner' && a.toStatus === 'refunded')).toBe(true);
  });
  test('MON-L2: no owner refund while the Relay route is open, or after Relay refunded the buyer itself', async () => {
    const f = await inReview();
    const id = f.order.orderId;
    const full = f.amountIn + f.fee;
    for (const open of ['pending', 'waiting', 'unknown'] as const) {
      relayState = open;
      await expect(recordOwnerRefund(id, { txHash: hash32('r'), amount: full, reason: 'x' })).rejects.toThrow(
        'the Relay route is not final',
      );
    }
    relayState = 'refund';
    await expect(recordOwnerRefund(id, { txHash: hash32('r'), amount: full, reason: 'x' })).rejects.toThrow(
      'Relay refunded this deposit',
    );
    const row = await getOrder(id);
    if (!row) throw new Error('missing');
    relayState = 'pending';
    const ev = await refundEvidence(id);
    expect(() => refundPlan(row, { usdg: USDG, chainId: 4663, safe: null, nonce: null }, ev)).toThrow(
      'not final',
    );
    expect(await status(id)).toBe('review');
    relayState = 'failure';
    await recordOwnerRefund(id, {
      txHash: ownerRefundTx('mon-l2', [{ value: full }]),
      amount: full,
      reason: 'relay failure',
    });
    expect(await status(id)).toBe('refunded');
  });
  test('the refund transaction is read on chain: USDG from the fee Safe to the payer, exact, after the deposit, unclaimed', async () => {
    const f = await inReview();
    const id = f.order.orderId;
    const full = f.amountIn + f.fee;
    const refused = async (txHash: string, why: string, amount = full) => {
      await expect(recordOwnerRefund(id, { txHash, amount, reason: 'x' })).rejects.toThrow(why);
      expect(await status(id)).toBe('review');
    };
    const OTHER = '0x2222222222222222222222222222222222222222';
    await refused(hash32('never-sent'), 'could not be read on this chain');
    await refused(ownerRefundTx('reverted', [{ value: full }], { status: 'reverted' }), 'reverted on chain');
    await refused(
      ownerRefundTx('not-from-safe', [{ from: OTHER, value: full }]),
      'no USDG transfer of exactly',
    );
    await refused(ownerRefundTx('not-to-payer', [{ to: OTHER, value: full }]), 'no USDG transfer of exactly');
    await refused(ownerRefundTx('short', [{ value: full - 1n }]), 'no USDG transfer of exactly');
    await refused(
      ownerRefundTx('other-token', [{ token: OTHER, value: full }]),
      'no USDG transfer of exactly',
    );
    await refused(
      ownerRefundTx('deposit-only-sent', [{ value: f.amountIn }]),
      'no USDG transfer of exactly',
      full,
    );
    await refused(ownerRefundTx('twice', [{ value: full }, { value: full }]), 'more than one matching');
    await refused(ownerRefundTx('same-block', [{ value: full }], { block: 10n }), 'not after the deposit');
    await refused(ownerRefundTx('before', [{ value: full }], { block: 9n }), 'not after the deposit');
    // the order's own payment transaction (claimed in payment_claims) is not a refund
    const paid = hash32(`tx-${id}`);
    chainReceipts.set(paid, {
      ...ok(goodLogs(f)),
      logs: [...goodLogs(f), transferLog(USDG, FEE_SAFE, BUYER, full)],
    });
    await refused(paid, 'payment on record');
    // no fee Safe configured: the sender cannot be checked
    orderSettings.feeSafe = () => '';
    await refused(ownerRefundTx('no-safe', [{ value: full }]), 'FEE_SAFE_ADDRESS is not set');
    orderSettings.feeSafe = () => FEE_SAFE;
    expect((await getDb().select().from(refunds)).length).toBe(0);
    // the real one: one exact USDG transfer from the fee Safe to the payer, after the deposit
    const good = ownerRefundTx('good', [{ value: full }, { from: OTHER, to: OTHER, value: 1n }]);
    await recordOwnerRefund(id, { txHash: good, amount: full, reason: 'relay failure' });
    expect(await status(id)).toBe('refunded');
    const [row] = await getDb().select().from(refunds);
    expect(row?.txHash).toBe(good.toLowerCase());
  });
  test('the worker never leaves review', async () => {
    const f = await inReview();
    relayState = 'success';
    expect(await advanceOrder(f.order.orderId)).toBe('review');
  });
});

// ---------- Relay refund matching (spec section 6) ----------

describe('Relay refund matching', () => {
  async function landedWithRefund(
    o: { amount?: bigint; from?: string; linked?: boolean; payWith?: 'USDG' | 'ETH' } = {},
  ): Promise<{ f: Fixture; refundTx: Hex; depositTx: Hex }> {
    const f = await makeOrder({ payWith: o.payWith });
    relayState = 'pending';
    let depositTx: Hex;
    if (o.payWith === 'ETH') {
      await recordBuiltOrder(f.order);
      depositTx = hash32(`tx-${f.order.orderId}`);
      await submitTx(f.order.orderId, [depositTx, hash32(`fee-${f.order.orderId}`)]);
      await transition(f.order.orderId, 'built', 'landed', { actor: 'worker' });
    } else {
      depositTx = await builtAndSubmitted(f, ok(goodLogs(f)));
      expect(await advanceOrder(f.order.orderId)).toBe('landed');
    }
    const refundTx = hash32(`refund-${f.order.orderId}`);
    chainReceipts.set(refundTx, ok([transferLog(USDG, o.from ?? DEPOSITORY, BUYER, o.amount ?? f.amountIn)]));
    relayState = 'refund';
    relayDetail = {
      status: 'refund',
      inTxHashes: o.linked === false ? [hash32('someone-else')] : [depositTx],
      txHashes: [refundTx],
      originChainId: 4663,
      refundFailReason: null,
    };
    return { f, refundTx, depositTx };
  }

  test('matched (Relay status refund, exact USDG back from the depository, linked): refunded once, with ledger', async () => {
    const { f, refundTx } = await landedWithRefund();
    const id = f.order.orderId;
    expect(await advanceOrder(id)).toBe('refunded');
    const [r] = await getDb().select().from(refunds).where(eq(refunds.orderId, id));
    expect(r?.source).toBe('relay');
    expect(r?.amount).toBe(f.amountIn);
    expect(r?.txHash).toBe(refundTx);
    const ledger = await getDb().select().from(ledgerEntries).where(eq(ledgerEntries.orderId, id));
    const net = (acct: string) =>
      ledger.filter((l) => l.account === acct).reduce((s, l) => s + l.debit - l.credit, 0n);
    expect(net('relay_in_flight')).toBe(0n);
    expect(net('buyer')).toBe(-f.fee); // the deposit came back; the Kestrel fee stays with the fee Safe
    expect(net('fee_safe')).toBe(f.fee);
    const audit = await getDb().select().from(auditLog).where(eq(auditLog.orderId, id));
    expect(audit.some((a) => a.actor === 'worker' && a.toStatus === 'refunded')).toBe(true);
    // again: nothing more happens
    expect((await settleRelayRefund(id)).reason).toBe('not_matchable_status');
    expect((await getDb().select().from(refunds)).length).toBe(1);
  });

  test('a solver address from Relay counts as a Relay address', async () => {
    const { f } = await landedWithRefund({ from: SOLVER });
    expect(await advanceOrder(f.order.orderId)).toBe('refunded');
  });

  for (const [name, o, why] of [
    ['an amount net of refund gas (not exact)', { amount: 52_329_999n }, 'no_exact_transfer'],
    ['USDG from an address that is not Relay', { from: OTHER }, 'no_exact_transfer'],
    ['a refund not linked to our deposit', { linked: false }, 'deposit_not_linked'],
    ['an ETH order (no log to check)', { payWith: 'ETH' as const }, 'eth_not_matched'],
  ] as const)
    test(`${name}: stays in review`, async () => {
      const { f } = await landedWithRefund(o);
      expect(await advanceOrder(f.order.orderId)).toBe('review');
      const row = await getOrder(f.order.orderId);
      expect(row?.reviewReason).toBe('relay_refund');
      const audit = await getDb().select().from(auditLog).where(eq(auditLog.orderId, f.order.orderId));
      expect(audit.some((a) => (a.detail as { match?: string }).match === why)).toBe(true);
      expect((await getDb().select().from(refunds)).length).toBe(0);
    });

  test('Relay says the refund failed, or the status is unreadable: stays in review', async () => {
    const { f } = await landedWithRefund();
    if (relayDetail) relayDetail.refundFailReason = 'AMOUNT_TOO_LOW_TO_REFUND';
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    relayDetail = null;
    expect((await settleRelayRefund(f.order.orderId)).reason).toBe('status_unreadable');
    expect(await status(f.order.orderId)).toBe('review');
  });

  test('one refund transfer is recorded once: a second order claiming it stays in review', async () => {
    const a = await landedWithRefund();
    expect(await advanceOrder(a.f.order.orderId)).toBe('refunded');
    const b = await landedWithRefund();
    if (relayDetail) relayDetail.txHashes = [a.refundTx];
    expect(await advanceOrder(b.f.order.orderId)).toBe('review');
    expect((await getDb().select().from(refunds)).length).toBe(1);
    expect(alerts).toContainEqual({
      key: `order-review:${b.f.order.orderId}:relay_refund`,
      level: 'critical',
    });
  });

  test('a review order closes later when the refund shows up (sweep), crediting what the ledger moved', async () => {
    const { f } = await landedWithRefund();
    const saved = relayDetail;
    relayDetail = null; // not visible yet
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    relayDetail = saved;
    expect(await sweepRelayRefunds()).toEqual({ checked: 1, refunded: 1 });
    expect(await status(f.order.orderId)).toBe('refunded');
    expect(await sweepRelayRefunds()).toEqual({ checked: 0, refunded: 0 });
  });

  test('bridged then review: the refund credits provider_invoice', async () => {
    const f = await makeOrder();
    await toBridged(f);
    const id = f.order.orderId;
    await transition(id, 'bridged', 'review', { actor: 'worker', reason: 'relay_refund' });
    const refundTx = hash32(`refund-${id}`);
    chainReceipts.set(refundTx, ok([transferLog(USDG, DEPOSITORY, BUYER, f.amountIn)]));
    relayDetail = {
      status: 'refund',
      inTxHashes: [hash32(`tx-${id}`)],
      txHashes: [refundTx],
      originChainId: 4663,
      refundFailReason: null,
    };
    expect((await settleRelayRefund(id)).status).toBe('refunded');
    const rows = await getDb().select().from(ledgerEntries).where(eq(ledgerEntries.orderId, id));
    const credit = rows.find((r) => r.entryRef === `relay-refund:${id}` && r.credit > 0n);
    expect(credit?.account).toBe('provider_invoice');
  });
});

// ---------- review exit: the Provider delivered late ----------

describe('owner exit: Provider delivered late', () => {
  async function stuckLanded(): Promise<Fixture> {
    const f = await makeOrder();
    await builtAndSubmitted(f, ok(goodLogs(f)));
    expect(await advanceOrder(f.order.orderId)).toBe('landed');
    now = () => Date.now() + (orderSettings.stuckSec + 5) * 1000;
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    now = () => Date.now();
    return f;
  }
  async function issueFailedTwice(): Promise<Fixture> {
    const f = await makeOrder();
    await toBridged(f);
    await mockControl.markPaid(f.order.invoiceId);
    issueImpl = async () => {
      throw new ProviderError('unknown', 'unavailable');
    };
    expect(await advanceOrder(f.order.orderId)).toBe('paid');
    expect(await advanceOrder(f.order.orderId)).toBe('review');
    issueImpl = (invoiceId, idemKey) => mockProvider.issue(invoiceId, idemKey);
    return f;
  }

  test('invoice not paid at the Provider: refused, nothing changes', async () => {
    const f = await stuckLanded();
    await expect(markDelivered(f.order.orderId, { reason: 'Provider says delivered' })).rejects.toThrow(
      'not paid',
    );
    expect(await status(f.order.orderId)).toBe('review');
  });

  test('invoice paid, no card yet: back to paid with a fresh issue budget, bridge posted, worker fulfils', async () => {
    const f = await stuckLanded();
    const id = f.order.orderId;
    await mockControl.markPaid(f.order.invoiceId);
    const r = await markDelivered(id, { reason: 'Relay was slow; the Provider confirmed payment' });
    expect(r.order.status).toBe('paid');
    expect(r.order.issueAttempts).toBe(0);
    const refs = (await getDb().select().from(ledgerEntries).where(eq(ledgerEntries.orderId, id))).map(
      (l) => l.entryRef.split(':')[0],
    );
    expect(refs).toContain('bridge');
    expect(await advanceOrder(id)).toBe('fulfilled');
    const audit = await getDb().select().from(auditLog).where(eq(auditLog.orderId, id));
    const exit = audit.find((a) => a.actor === 'owner' && a.toStatus === 'paid');
    expect((exit?.detail as { exit?: string } | undefined)?.exit).toBe('provider_delivered_late');
  });

  test('issue counter spent, Provider made the card after all: the worker does not bounce it back', async () => {
    const f = await issueFailedTwice();
    const id = f.order.orderId;
    expect((await getOrder(id))?.issueAttempts).toBe(2);
    const r = await markDelivered(id, { reason: 'Provider issued late' });
    expect(r.order.status).toBe('paid');
    expect(await advanceOrder(id)).toBe('fulfilled');
  });

  test('card delivered at the Provider: straight to fulfilled with the card on record', async () => {
    const f = await issueFailedTwice();
    const id = f.order.orderId;
    const { cardId } = await mockProvider.issue(f.order.invoiceId, id);
    await mockControl.deliver(cardId, '1234');
    const r = await markDelivered(id, { reason: 'Provider delivered late', providerCardId: cardId });
    expect(r.order.status).toBe('fulfilled');
    const [card] = await getDb().select().from(cards).where(eq(cards.orderId, id));
    expect(card?.providerCardId).toBe(cardId);
    expect(card?.status).toBe('delivered');
    expect(card?.last4).toBe('1234');
  });

  test('a failed card, an order not in review, or no reason: refused', async () => {
    const f = await issueFailedTwice();
    const id = f.order.orderId;
    const { cardId } = await mockProvider.issue(f.order.invoiceId, id);
    await mockControl.failCard(cardId);
    await expect(markDelivered(id, { reason: 'x', providerCardId: cardId })).rejects.toThrow('failed');
    await expect(markDelivered(id, { reason: '  ' })).rejects.toThrow('reason');
    const g = await makeOrder();
    await recordBuiltOrder(g.order);
    await expect(markDelivered(g.order.orderId, { reason: 'x' })).rejects.toThrow('not review');
    expect(await status(id)).toBe('review');
  });

  test('no landed payment of ours on record: refused', async () => {
    const f = await makeOrder();
    await recordBuiltOrder(f.order);
    await transition(f.order.orderId, 'built', 'review', {
      actor: 'worker',
      reason: 'paid_without_landed_payment',
    });
    await mockControl.markPaid(f.order.invoiceId);
    await expect(markDelivered(f.order.orderId, { reason: 'x' })).rejects.toThrow('No landed payment');
  });
});

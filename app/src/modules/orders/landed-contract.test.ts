import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  type Hex,
  keccak256,
  type Log,
  pad,
  toHex,
} from 'viem';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { auditLog } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { checkoutEventsAbi, depositoryEventsAbi, hashOrder, orderIdBytes32 } from '../checkout/contract';
import { depositoryAbi } from '../checkout/guard';
import { batchHash, type CheckoutOrder } from '../checkout/service';
import { mockProvider } from '../provider/mock';
import { advanceOrder, orderDeps, orderSettings } from './advance';
import { type ContractLandedExpect, checkContractLanded, type ReceiptView } from './landed';
import * as owner from './owner';
import { claimsForOrder } from './payments';
import { recordBuiltOrder, submitTx } from './repository';

// The contract-path landed rule (security review r1a-receipt-01): every point refuses on its own.

const USDG = config.USDG_ADDRESS.toLowerCase() as `0x${string}`;
const DEPOSITORY = config.RELAY_ALLOWED_TARGETS[0] as `0x${string}`;
const CHECKOUT = '0x00000000000000000000000000000000c0ffee01' as const;
const FEE_SAFE = '0x00000000000000000000000000000000000fee05' as const;
const BUYER = '0x1111111111111111111111111111111111111111' as const;
const OTHER = '0x2222222222222222222222222222222222222222' as const;
const hash32 = (seed: string) => keccak256(toHex(seed));
const DEPOSIT = 52_330_000n;
const FEE = 750_000n;
const DEPOSIT_ID = hash32('relay-deposit-id');

type L = Log<bigint, number, false>;
const base = (address: string, topics: Hex[], data: Hex): L => ({
  address: address as `0x${string}`,
  topics: topics as [Hex, ...Hex[]],
  data,
  blockHash: hash32('b'),
  blockNumber: 10n,
  logIndex: 0,
  transactionHash: hash32('t'),
  transactionIndex: 0,
  removed: false,
});
const receiptLog = (
  o: {
    from?: string;
    orderHash?: Hex;
    relayRequestId?: Hex;
    payer?: string;
    amountIn?: bigint;
    fee?: bigint;
  } = {},
  orderHash: Hex = hash32('order'),
): L =>
  base(
    o.from ?? CHECKOUT,
    encodeEventTopics({
      abi: checkoutEventsAbi,
      eventName: 'CheckoutReceipt',
      args: {
        orderHash: o.orderHash ?? orderHash,
        relayRequestId: o.relayRequestId ?? DEPOSIT_ID,
        payer: (o.payer ?? BUYER) as Hex,
      },
    }) as Hex[],
    encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [o.amountIn ?? DEPOSIT, o.fee ?? FEE]),
  );
const depositLog = (
  o: { from?: string; depositor?: string; token?: string; amount?: bigint; id?: Hex } = {},
): L =>
  base(
    o.from ?? DEPOSITORY,
    encodeEventTopics({ abi: depositoryEventsAbi, eventName: 'RelayErc20Deposit' }) as Hex[],
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
      [(o.depositor ?? BUYER) as Hex, (o.token ?? USDG) as Hex, o.amount ?? DEPOSIT, o.id ?? DEPOSIT_ID],
    ),
  );
const transferLog = (token: string, from: string, to: string, value: bigint): L =>
  base(
    token,
    encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: from as Hex, to: to as Hex },
    }) as Hex[],
    encodeAbiParameters([{ type: 'uint256' }], [value]),
  );
/** What a real payWithPermit leaves in its receipt (order of the contract's own calls). */
const paidLogs = (orderHash: Hex = hash32('order')): L[] => [
  transferLog(USDG, BUYER, CHECKOUT, DEPOSIT + FEE),
  transferLog(USDG, CHECKOUT, DEPOSITORY, DEPOSIT),
  depositLog(),
  transferLog(USDG, CHECKOUT, FEE_SAFE, FEE),
  receiptLog({}, orderHash),
];
const ok = (logs: L[]): ReceiptView => ({ status: 'success', logs, blockNumber: 10n });
const expectFor = (over: Partial<ContractLandedExpect> = {}): ContractLandedExpect => ({
  checkout: CHECKOUT,
  usdg: USDG,
  buyer: BUYER,
  orderHash: hash32('order'),
  depositId: DEPOSIT_ID,
  depository: DEPOSITORY,
  depositAmount: DEPOSIT,
  feeSafe: FEE_SAFE,
  feeAmount: FEE,
  allowedDepositories: [DEPOSITORY],
  ...over,
});
const reason = (
  logs: L[],
  over: Partial<ContractLandedExpect> = {},
  status: 'success' | 'reverted' = 'success',
) => {
  const r = checkContractLanded({ status, logs, blockNumber: 10n }, expectFor(over));
  return r.landed ? 'landed' : r.reason;
};
const swap = (i: number, l: L, logs = paidLogs()) => logs.map((x, j) => (j === i ? l : x));
const without = (i: number, logs = paidLogs()) => logs.filter((_, j) => j !== i);

describe('contract landed check (pure)', () => {
  test('a real payWithPermit receipt lands', () => {
    expect(reason(paidLogs())).toBe('landed');
  });
  test('reverted', () => expect(reason(paidLogs(), {}, 'reverted')).toBe('reverted'));
  test('depository outside the allow list', () =>
    expect(reason(paidLogs(), { allowedDepositories: [OTHER] })).toBe('depository_not_allowed'));
  test('1. a CheckoutReceipt from any other emitter does not count', () => {
    expect(reason(swap(4, receiptLog({ from: OTHER })))).toBe('no_checkout_receipt');
    expect(reason(without(4))).toBe('no_checkout_receipt');
    expect(reason(paidLogs(), { checkout: OTHER })).toBe('no_checkout_receipt');
  });
  test('2. the order hash must be the stored order', () => {
    expect(reason(swap(4, receiptLog({ orderHash: hash32('tampered') })))).toBe('order_hash_mismatch');
  });
  test('3. the payer must be the buyer, and the receipt must carry the order id, amount and fee', () => {
    expect(reason(swap(4, receiptLog({ payer: OTHER })))).toBe('payer_mismatch');
    expect(reason(swap(4, receiptLog({ relayRequestId: hash32('x') })))).toBe('receipt_mismatch');
    expect(reason(swap(4, receiptLog({ amountIn: DEPOSIT - 1n })))).toBe('receipt_mismatch');
    expect(reason(swap(4, receiptLog({ fee: FEE + 1n })))).toBe('receipt_mismatch');
  });
  test('4. the depository deposit event: same id, depositor = payer, USDG, exact amount', () => {
    expect(reason(without(2))).toBe('no_deposit_event');
    expect(reason(swap(2, depositLog({ id: hash32('other id') })))).toBe('no_deposit_event');
    expect(reason(swap(2, depositLog({ from: OTHER })))).toBe('no_deposit_event');
    expect(reason(swap(2, depositLog({ depositor: CHECKOUT })))).toBe('deposit_mismatch');
    expect(reason(swap(2, depositLog({ token: OTHER })))).toBe('deposit_mismatch');
    expect(reason(swap(2, depositLog({ amount: DEPOSIT + 1n })))).toBe('deposit_mismatch');
  });
  test('5. the exact USDG fee Transfer from the checkout to the fee Safe', () => {
    expect(reason(without(3))).toBe('no_fee_transfer');
    expect(reason(swap(3, transferLog(USDG, BUYER, FEE_SAFE, FEE)))).toBe('no_fee_transfer');
    expect(reason(swap(3, transferLog(USDG, CHECKOUT, OTHER, FEE)))).toBe('no_fee_transfer');
    expect(reason(swap(3, transferLog(OTHER, CHECKOUT, FEE_SAFE, FEE)))).toBe('no_fee_transfer');
    expect(reason(swap(3, transferLog(USDG, CHECKOUT, FEE_SAFE, FEE - 1n)))).toBe('fee_amount_mismatch');
  });
  test('a recordReceipt beside a direct deposit, with the fee paid by the buyer, does not land', () => {
    const logs = [
      transferLog(USDG, BUYER, DEPOSITORY, DEPOSIT),
      depositLog(),
      transferLog(USDG, BUYER, FEE_SAFE, FEE),
      receiptLog(),
    ];
    expect(reason(logs)).toBe('no_fee_transfer');
  });
});

// ---------- through advanceOrder and the database ----------

function makeOrder(): CheckoutOrder {
  const orderId = `ord_${crypto.randomUUID().replaceAll('-', '')}`;
  const calls = [
    {
      to: USDG,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEPOSITORY, DEPOSIT] }),
      value: 0n,
    },
    {
      to: DEPOSITORY,
      data: encodeFunctionData({
        abi: depositoryAbi,
        functionName: 'depositErc20',
        args: [BUYER, USDG, DEPOSIT, DEPOSIT_ID],
      }),
      value: 0n,
    },
    {
      to: USDG,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FEE_SAFE, FEE] }),
      value: 0n,
    },
  ];
  const now = Date.now();
  return {
    orderId,
    status: 'built',
    buyer: BUYER,
    productId: 'visa-us-virtual',
    amountMicros: '50000000',
    recipientEmailHash: hash32('someone@example.com'),
    invoiceId: '',
    invoiceExpiresAt: now + 30 * 60_000,
    payWith: 'USDG',
    total: (DEPOSIT + FEE).toString(),
    relayRequestId: hash32(`request-${orderId}`),
    amountIn: DEPOSIT.toString(),
    providerFeeMicros: '2250000',
    relayFeeMicros: '80000',
    kestrelFeeMicros: FEE.toString(),
    totalMicros: (DEPOSIT + FEE).toString(),
    maxTotalMicros: (DEPOSIT + FEE + 2_000_000n).toString(),
    lockedUntil: now + 15 * 60_000 + 123,
    batchHash: batchHash(calls),
    calls: calls.map((c) => ({ to: c.to, data: c.data, value: c.value.toString() })),
    createdAt: now,
  };
}

/** The order hash the service would have built for this order (deadline = lock in whole seconds). */
const storedHash = (o: CheckoutOrder) =>
  hashOrder({
    orderId: orderIdBytes32(o.orderId),
    relayRequestId: DEPOSIT_ID,
    payer: BUYER,
    depository: DEPOSITORY,
    depositAmount: DEPOSIT,
    feeAmount: FEE,
    feeSafe: FEE_SAFE,
    deadline: BigInt(Math.floor(o.lockedUntil / 1000)),
  });

describe('advance: built, KestrelCheckout path', () => {
  const chain = new Map<string, ReceiptView>();
  const original = { ...orderDeps };
  const originalCheckout = orderSettings.checkout;
  beforeAll(() => runMigrations(config.DATABASE_URL));
  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE payment_claims, payment_hints, audit_log, refunds, receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
    );
    // a landing counts the paid card on the wallet window (r2-money-01): every test starts with empty windows
    const keys = [...(await getRedis().keys('kestrel:*')), ...(await getRedis().keys('fraud:vel:*'))];
    if (keys.length) await getRedis().del(...keys);
    chain.clear();
    orderSettings.checkout = () => CHECKOUT;
    // chain-shaped receipts: each log carries its own transaction hash and position
    orderDeps.receipts = () => ({
      getTransactionReceipt: async ({ hash }) => {
        const r = chain.get(hash);
        if (!r) throw new Error('TransactionReceiptNotFoundError');
        return { ...r, logs: r.logs.map((l, i) => ({ ...l, transactionHash: hash as Hex, logIndex: i })) };
      },
      getTransaction: async () => {
        throw new Error('not used');
      },
    });
    orderDeps.logs = () => ({ getBlockNumber: async () => 100n, getLogs: async () => [] });
    orderDeps.alert = async () => false;
    orderDeps.relayStatus = async () => 'pending';
  });
  afterAll(async () => {
    Object.assign(orderDeps, original);
    orderSettings.checkout = originalCheckout;
    await closeDb();
    await closeRedis();
  });

  async function submitted(logs: L[]): Promise<CheckoutOrder> {
    const invoice = await mockProvider.createInvoice({
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      recipientEmail: 'someone@example.com',
      idemKey: `inv-${crypto.randomUUID()}`,
    });
    const o = { ...makeOrder(), invoiceId: invoice.invoiceId };
    await recordBuiltOrder(o);
    const tx = hash32(`tx-${o.orderId}`);
    chain.set(tx, ok(logs));
    await submitTx(o.orderId, tx);
    return o;
  }

  test('a receipt for the stored order lands, and the audit row says path = contract', async () => {
    const o0 = makeOrder();
    // the hash depends on the order id and lock, so build the order first and pay exactly it
    const invoice = await mockProvider.createInvoice({
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      recipientEmail: 'someone@example.com',
      idemKey: `inv-${o0.orderId}`,
    });
    const o = { ...o0, invoiceId: invoice.invoiceId };
    await recordBuiltOrder(o);
    const tx = hash32(`tx-${o.orderId}`);
    chain.set(tx, ok(paidLogs(storedHash(o))));
    await submitTx(o.orderId, tx);
    expect(await advanceOrder(o.orderId)).toBe('landed');
    const rows = await getDb().select().from(auditLog).where(eq(auditLog.orderId, o.orderId));
    const landed = rows.find((r) => r.toStatus === 'landed');
    expect((landed?.detail as { path?: string } | undefined)?.path).toBe('contract');
  });
  test('a receipt for a tampered order (other hash) is refused and stays built', async () => {
    const o = await submitted(paidLogs(hash32('someone else')));
    expect(await advanceOrder(o.orderId)).toBe('built');
    expect(await claimsForOrder(o.orderId)).toEqual([]);
  });
  test('with CHECKOUT_ADDRESS empty the same receipt is judged by the batch rule and refused', async () => {
    orderSettings.checkout = () => '';
    const o = await submitted(paidLogs());
    expect(await advanceOrder(o.orderId)).toBe('built');
    expect(await claimsForOrder(o.orderId)).toEqual([]);
  });
  test('with CHECKOUT_ADDRESS set, a plain batch receipt still lands with path = batch', async () => {
    const o = await submitted([
      transferLog(USDG, BUYER, DEPOSITORY, DEPOSIT),
      depositLog(),
      transferLog(USDG, BUYER, FEE_SAFE, FEE),
    ]);
    expect(await advanceOrder(o.orderId)).toBe('landed');
    const rows = await getDb().select().from(auditLog).where(eq(auditLog.orderId, o.orderId));
    expect((rows.find((r) => r.toStatus === 'landed')?.detail as { path?: string } | undefined)?.path).toBe(
      'batch',
    );
  });
  test('MON-L1: the owner can attach a KestrelCheckout payment nobody reported', async () => {
    const o0 = makeOrder();
    const invoice = await mockProvider.createInvoice({
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      recipientEmail: 'someone@example.com',
      idemKey: `inv-${o0.orderId}`,
    });
    const o = { ...o0, invoiceId: invoice.invoiceId };
    await recordBuiltOrder(o);
    const tx = hash32(`tx-${o.orderId}`);
    chain.set(tx, ok(paidLogs(storedHash(o))));
    // no hint: the worker never saw it; the owner attaches the buyer's transaction
    expect(await advanceOrder(o.orderId)).toBe('built');
    const landed = await owner.attachPayment(o.orderId, { txHashes: [tx], reason: 'buyer sent the hash' });
    expect(landed.status).toBe('landed');
    expect((await claimsForOrder(o.orderId)).map((c) => c.kind).sort()).toEqual(['deposit', 'fee']);
    const rows = await getDb().select().from(auditLog).where(eq(auditLog.orderId, o.orderId));
    expect(rows.find((r) => r.toStatus === 'landed')?.actor).toBe('owner');
  });
  test('MON-L1: a contract receipt for another order hash is still refused on attach', async () => {
    const o = await submitted(paidLogs(hash32('someone else')));
    const tx = hash32(`tx-${o.orderId}`);
    await expect(owner.attachPayment(o.orderId, { txHashes: [tx], reason: 'x' })).rejects.toThrow(
      'do not pay this order',
    );
  });
  test('orderIdBytes32 maps back to the order id', () => {
    const o = makeOrder();
    expect(orderIdBytes32(o.orderId)).toBe(pad(`0x${o.orderId.slice(4)}`, { size: 32 }));
    expect(() => orderIdBytes32('ord_nope')).toThrow();
  });
});

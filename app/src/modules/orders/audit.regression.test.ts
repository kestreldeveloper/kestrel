// Outside-audit regressions on 9cc5830 (payment attribution): MON-01 / M-1 and its variants. Each test is an audit
// PoC turned around to assert the SAFE outcome, so it FAILS on 9cc5830 and passes on the fix.
//
// MON-01: a Relay deposit event's `from` is the depositor ARGUMENT, so a stranger could fund a deposit naming a victim
// buyer and pair it with the victim's own standalone fee transfer (USDG or ETH; single order, 1-row org batch; via a
// hint or the worker's own log search). The victim's paid order then lost its fee. Fixed in attribution.ts: a deposit
// counts only when the payer's own funds paid it in that same transaction.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex, keccak256, parseAbi, toHex } from 'viem';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { batches, orgs, paymentClaims } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { submitBatchPayment } from '../batches/service';
import { batchHash, type CheckoutOrder } from '../checkout/service';
import { mockProvider } from '../provider/mock';
import { advanceOrder as advanceOnce, orderDeps, orderSettings } from './advance';
import { matchPayment, type PaymentExpect, type Sent } from './attribution';
import * as owner from './owner';
import { claimsForOrder } from './payments';
import * as repo from './repository';
import { FakeChain, logs } from './testchain';
import { closeOrdersQueue } from './worker';

const USDG = config.USDG_ADDRESS.toLowerCase() as `0x${string}`;
const DEPOSITORY = config.RELAY_ALLOWED_TARGETS[0]?.toLowerCase() as `0x${string}`;
const FEE_SAFE = '0x00000000000000000000000000000000000fee05' as const;
const VICTIM = '0x1111111111111111111111111111111111111111' as const;
const STRANGER = '0x9999999999999999999999999999999999999999' as const;
const BUNDLER = '0x4337433743374337433743374337433743374337' as const;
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
let now = Date.now();
let relayState = 'pending';
const original = { ...orderDeps };
const originalCheckout = orderSettings.checkout;

type Made = { id: string; depositId: Hex; invoiceId: string };

/** What a public quote builds with body.buyer = VICTIM (the route never checks who is asking). */
async function newOrder(tag: string, asset: 'USDG' | 'ETH' = 'USDG'): Promise<Made> {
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
            args: [VICTIM, depositId],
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
            args: [VICTIM, USDG, AMOUNT, depositId],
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
    buyer: VICTIM,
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
  } as CheckoutOrder);
  return { id, depositId, invoiceId: invoice.invoiceId };
}

/** A USDG Relay deposit naming the victim as depositor, paid from `funder`'s USDG and sent by `from`. */
const usdgDeposit = (funder: string, depositId: Hex, from = funder) =>
  chain.send({
    from,
    to: DEPOSITORY,
    logs: [
      logs.transfer(USDG, funder, DEPOSITORY, AMOUNT),
      logs.deposit(DEPOSITORY, VICTIM, USDG, AMOUNT, depositId),
    ],
  });
const usdgVictimFee = () =>
  chain.send({ from: VICTIM, to: USDG, logs: [logs.transfer(USDG, VICTIM, FEE_SAFE, FEE)] });
const ethDeposit = (from: string, depositId: Hex) =>
  chain.send({
    from,
    to: DEPOSITORY,
    value: WEI,
    logs: [logs.nativeDeposit(DEPOSITORY, VICTIM, WEI, depositId)],
  });
const ethVictimFee = () => chain.send({ from: VICTIM, to: FEE_SAFE, value: WEI_FEE });

async function advance(id: string) {
  for (let i = 0; i < 100; i++) {
    const r = await advanceOnce(id);
    if (r !== null) return r;
    await Bun.sleep(20);
  }
  return null;
}
const status = async (id: string) => (await repo.getOrder(id))?.status;
const feeClaims = () => getDb().select().from(paymentClaims).where(eq(paymentClaims.kind, 'fee'));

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
  chain = new FakeChain(4663, crypto.randomUUID());
  now = Date.now();
  relayState = 'pending';
  orderDeps.receipts = () => chain.reader() as never;
  orderDeps.logs = () => chain.reader() as never;
  orderDeps.relayStatus = async () => relayState as never;
  orderDeps.now = () => now;
  orderDeps.alert = async () => false;
  orderDeps.provider = () => mockProvider;
  orderSettings.checkout = () => '';
});
afterAll(async () => {
  Object.assign(orderDeps, original);
  orderSettings.checkout = originalCheckout;
  await closeOrdersQueue();
  await closeDb();
  await closeRedis();
});

describe('MON-01: a stranger cannot land an order on the victim fee', () => {
  test('project audit PoC turned around: the attacker order stays built; the victim order lands on its own fee', async () => {
    const victim = await newOrder('victim');
    const attacker = await newOrder('attacker');
    const vDeposit = usdgDeposit(VICTIM, victim.depositId);
    const vFee = usdgVictimFee();
    const aDeposit = usdgDeposit(STRANGER, attacker.depositId);
    // the attacker reports first, pairing its own deposit with the victim's lone fee
    await repo.submitTx(attacker.id, [aDeposit, vFee]);
    expect(await advance(attacker.id)).toBe('built');
    expect(await claimsForOrder(attacker.id)).toHaveLength(0);

    await repo.submitTx(victim.id, [vDeposit, vFee]);
    expect(await advance(victim.id)).toBe('landed');
    relayState = 'success';
    await mockProviderPaid(victim.invoiceId, attacker.invoiceId);
    expect(await advance(victim.id)).toBe('fulfilled');
    expect(await advance(attacker.id)).toBe('built');
    const fees = await feeClaims();
    expect(fees).toHaveLength(1);
    expect(fees[0]?.orderId).toBe(victim.id);
    expect(fees[0]?.txHash).toBe(vFee.toLowerCase());
  }, 60_000);

  test('second audit C1 exploit 1 turned around (hint): B stays built with no claims, A lands', async () => {
    const a = await newOrder('victim');
    const b = await newOrder('stranger');
    const aDep = usdgDeposit(VICTIM, a.depositId);
    const aFee = usdgVictimFee();
    const bDep = usdgDeposit(STRANGER, b.depositId);
    await repo.submitTx(b.id, [bDep, aFee]);
    expect(await advance(b.id)).toBe('built');
    expect(await claimsForOrder(b.id)).toHaveLength(0);
    await repo.submitTx(a.id, [aDep, aFee]);
    expect(await advance(a.id)).toBe('landed');
  }, 60_000);

  test('second audit C1 exploit 2 turned around (no hint, the worker search): B stays built', async () => {
    const b = await newOrder('stranger');
    usdgVictimFee();
    usdgDeposit(STRANGER, b.depositId);
    now += (config.PAYMENT_SCAN_GRACE_SEC + 1) * 1000;
    expect(await advance(b.id)).toBe('built');
    expect(await claimsForOrder(b.id)).toHaveLength(0);
  }, 60_000);

  test('second audit C1 control still holds: a stranger deposit with a stranger fee never lands', async () => {
    const b = await newOrder('stranger');
    const bDep = usdgDeposit(STRANGER, b.depositId);
    const sFee = chain.send({
      from: STRANGER,
      to: USDG,
      logs: [logs.transfer(USDG, STRANGER, FEE_SAFE, FEE)],
    });
    await repo.submitTx(b.id, [bDep, sFee]);
    now += (config.PAYMENT_SCAN_GRACE_SEC + 1) * 1000;
    expect(await advance(b.id)).toBe('built');
    expect(await claimsForOrder(b.id)).toHaveLength(0);
  }, 60_000);

  test('variant (ETH, fee as a hint): a stranger ETH deposit naming the victim never takes the victim ETH fee', async () => {
    const a = await newOrder('victim-eth', 'ETH');
    const b = await newOrder('stranger-eth', 'ETH');
    const aDep = ethDeposit(VICTIM, a.depositId);
    const aFee = ethVictimFee();
    const bDep = ethDeposit(STRANGER, b.depositId);
    await repo.submitTx(b.id, [bDep, aFee]);
    expect(await advance(b.id)).toBe('built');
    expect(await claimsForOrder(b.id)).toHaveLength(0);
    // the victim's own ETH payment still lands on its own fee
    await repo.submitTx(a.id, [aDep, aFee]);
    expect(await advance(a.id)).toBe('landed');
  }, 60_000);

  test('variant (1-row org batch with any buyer): a stranger-funded row never lands on the victim fee', async () => {
    const orgId = `org_${keccak256(toHex(`o:${Math.random()}`)).slice(2, 34)}`;
    const batchId = `bat_${orgId.slice(4)}`;
    await getDb().insert(orgs).values({ id: orgId, name: 'audit' });
    const payHash = hash32(`pay:${batchId}`);
    await getDb()
      .insert(batches)
      .values({
        id: batchId,
        orgId,
        csvHash: hash32(`csv:${batchId}`),
        rows: 1,
        ok: 1,
        status: 'awaiting_payment',
        payer: VICTIM,
        payHash,
        payCalls: [],
        payTotal: AMOUNT + FEE,
        payFee: FEE,
      });
    const orderId = `ord_${keccak256(toHex(`${batchId}:0`)).slice(2, 34)}`;
    const depositId = hash32(`dep:${orderId}`);
    const invoice = await mockProvider.createInvoice({
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      recipientEmail: 'row@example.com',
      idemKey: orderId,
    });
    await repo.insertBatchOrder(getDb(), {
      orderId,
      batchId,
      payer: VICTIM,
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      providerFeeMicros: 2_250_000n,
      relayFeeMicros: 80_000n,
      kestrelFeeMicros: FEE,
      amountIn: AMOUNT,
      maxTotalMicros: AMOUNT + FEE + 2_000_000n,
      relayRequestId: hash32(`req:${orderId}`),
      invoiceId: invoice.invoiceId,
      invoiceExpiresAt: new Date(now + 30 * 60_000),
      lockedUntil: new Date(now + 20 * 60_000),
      recipientEmailHash: hash32('row@example.com'),
      batchHash: payHash,
      deposit: {
        to: DEPOSITORY,
        data: encodeFunctionData({
          abi: depositAbi,
          functionName: 'depositErc20',
          args: [VICTIM, USDG, AMOUNT, depositId],
        }),
        value: '0',
      },
      feeSafe: FEE_SAFE,
      createdAt: new Date(now),
    });
    const vFee = usdgVictimFee();
    const sDep = usdgDeposit(STRANGER, depositId);
    await submitBatchPayment(orgId, batchId, [sDep, vFee]);
    expect(await advance(orderId)).toBe('built');
    now += (config.PAYMENT_SCAN_GRACE_SEC + 1) * 1000;
    expect(await advance(orderId)).toBe('built');
    expect(await claimsForOrder(orderId)).toHaveLength(0);
  }, 60_000);

  test('owner attach recovers the victim order whose fee came late (no stranger can hold its fee)', async () => {
    const victim = await newOrder('victim');
    const vDeposit = usdgDeposit(VICTIM, victim.depositId);
    // the victim's wallet sent the deposit but not the fee before the invoice expired: past the tail, review
    await repo.submitTx(victim.id, [vDeposit]);
    expect(await advance(victim.id)).toBe('built');
    now += 3 * 3600_000;
    await advance(victim.id);
    const v = await repo.getOrder(victim.id);
    expect(v?.status).toBe('review');
    expect(v?.reviewReason).toBe('deposit_without_fee');
    // the victim then sends the fee; a stranger races to pair it with a deposit it funded itself, and fails
    const vFee = usdgVictimFee();
    const attacker = await newOrder('attacker');
    await repo.submitTx(attacker.id, [usdgDeposit(STRANGER, attacker.depositId), vFee]);
    expect(await advance(attacker.id)).toBe('built');
    // the owner attaches the buyer's two transactions: the fee is still free, so the order lands
    await owner.attachPayment(victim.id, { txHashes: [vDeposit, vFee], reason: 'buyer sent the fee hash' });
    expect(['landed', 'bridged', 'paid', 'fulfilled']).toContain((await status(victim.id)) as string);
    const fees = await feeClaims();
    expect(fees.map((f) => f.orderId)).toEqual([victim.id]);
  }, 60_000);
});

describe('MON-01: the funding rule on the matcher', () => {
  const expect1 = (payer: string, depositId: Hex, rows = 1): PaymentExpect => ({
    chainId: 4663,
    payer,
    asset: 'USDG',
    usdg: USDG,
    rows: Array.from({ length: rows }, (_, i) => ({
      orderId: `ord_${i}`,
      depositId: rows === 1 ? depositId : hash32(`${depositId}:${i}`),
      depository: DEPOSITORY,
      amount: AMOUNT,
    })),
    fee: { amount: FEE * BigInt(rows), to: FEE_SAFE },
    contract: null,
    allowedDepositories: [DEPOSITORY],
  });
  const sentOf = (hash: Hex): Sent => {
    const m = chain.mined.get(hash);
    return { hash, tx: m?.tx as never, receipt: m?.receipt as never };
  };

  test('a smart account paid through a bundler (its own USDG moves) still lands', () => {
    const id = hash32('bundled');
    const h = chain.send({
      from: BUNDLER,
      to: BUNDLER,
      logs: [
        logs.transfer(USDG, VICTIM, DEPOSITORY, AMOUNT),
        logs.deposit(DEPOSITORY, VICTIM, USDG, AMOUNT, id),
        logs.transfer(USDG, VICTIM, FEE_SAFE, FEE),
      ],
    });
    const m = matchPayment([sentOf(h)], expect1(VICTIM, id), () => false);
    expect(m.ok).toBe(true);
  });

  test('a Transfer from the payer logged AFTER the deposit does not fund it', () => {
    const id = hash32('after');
    const h = chain.send({
      from: STRANGER,
      to: DEPOSITORY,
      logs: [
        logs.transfer(USDG, STRANGER, DEPOSITORY, AMOUNT),
        logs.deposit(DEPOSITORY, VICTIM, USDG, AMOUNT, id),
        logs.transfer(USDG, VICTIM, DEPOSITORY, AMOUNT),
      ],
    });
    const m = matchPayment([sentOf(h), sentOf(usdgVictimFee())], expect1(VICTIM, id), () => false);
    expect(m).toMatchObject({ ok: false, reason: 'deposit_mismatch' });
  });

  test('a batch needs one payer Transfer per row: two rows cannot share one funding transfer', () => {
    const id = hash32('rows');
    const x = expect1(VICTIM, id, 2);
    const [r0, r1] = x.rows as unknown as [{ depositId: string }, { depositId: string }];
    const h = chain.send({
      from: VICTIM,
      to: VICTIM,
      logs: [
        logs.transfer(USDG, VICTIM, DEPOSITORY, AMOUNT),
        logs.deposit(DEPOSITORY, VICTIM, USDG, AMOUNT, r0.depositId),
        logs.deposit(DEPOSITORY, VICTIM, USDG, AMOUNT, r1.depositId),
        logs.transfer(USDG, VICTIM, FEE_SAFE, FEE * 2n),
      ],
    });
    expect(matchPayment([sentOf(h)], x, () => false)).toMatchObject({
      ok: false,
      reason: 'deposit_mismatch',
    });
    const good = chain.send({
      from: VICTIM,
      to: VICTIM,
      logs: [
        logs.transfer(USDG, VICTIM, DEPOSITORY, AMOUNT),
        logs.deposit(DEPOSITORY, VICTIM, USDG, AMOUNT, r0.depositId),
        logs.transfer(USDG, VICTIM, DEPOSITORY, AMOUNT),
        logs.deposit(DEPOSITORY, VICTIM, USDG, AMOUNT, r1.depositId),
        logs.transfer(USDG, VICTIM, FEE_SAFE, FEE * 2n),
      ],
    });
    expect(matchPayment([sentOf(good)], x, () => false).ok).toBe(true);
  });
});

async function mockProviderPaid(...invoiceIds: string[]) {
  const { mockControl } = await import('../provider/mock');
  for (const id of invoiceIds) await mockControl.markPaid(id);
}

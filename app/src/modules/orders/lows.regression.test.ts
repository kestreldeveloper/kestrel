// Regressions for the payment Lows of the fe39822 review (each failed on 696872a unless marked as a pin):
// - MON-04: a payer's funding Transfer was counted per match only, so in one shared bundle a stranger's self-funded
//   deposit naming the victim could count the victim's own funding Transfer. Now the Transfer must be this deposit's
//   own pull (after the depository's previous deposit in the transaction) and is claimed (kind funding) across orders.
// - MON-L3: five junk hints from anyone pushed a real, not yet mined ETH fee hint out of the window. Now the window is
//   per source and the read order is fair across sources.
// - readLoose (pin, passes before and after): a transaction read that fails once leaves an ETH order built, and the
//   next pass lands it.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex, keccak256, parseAbi, toHex } from 'viem';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { paymentHints } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { batchHash, type CheckoutOrder } from '../checkout/service';
import { mockProvider } from '../provider/mock';
import { advanceOrder as advanceOnce, orderDeps, orderSettings } from './advance';
import { matchPayment, type PaymentExpect, type Sent } from './attribution';
import { claimsForOrder, hintSettings } from './payments';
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
let seed = 'chain';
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

/** The hash FakeChain gives the n-th transaction from now (its hashes are deterministic per seed). */
const nextHash = (ahead = 1) => keccak256(toHex(`${seed}:tx:${chain.mined.size + ahead}`));

describe('MON-04: a funding Transfer funds one deposit, across orders', () => {
  test('two userOps in one bundle: the stranger deposit naming the victim does not count the victim Transfer', async () => {
    const victim = await newOrder('victim');
    const attacker = await newOrder('attacker');
    // one bundle: the victim's userOp (its pull, its deposit, its fee), then the attacker's self-funded deposit
    // naming the victim with the same amount
    const bundle = chain.send({
      from: BUNDLER,
      to: BUNDLER,
      logs: [
        logs.transfer(USDG, VICTIM, DEPOSITORY, AMOUNT),
        logs.deposit(DEPOSITORY, VICTIM, USDG, AMOUNT, victim.depositId),
        logs.transfer(USDG, VICTIM, FEE_SAFE, FEE),
        logs.transfer(USDG, STRANGER, DEPOSITORY, AMOUNT),
        logs.deposit(DEPOSITORY, VICTIM, USDG, AMOUNT, attacker.depositId),
      ],
    });
    // the attacker reports first
    await repo.submitTx(attacker.id, bundle);
    expect(await advance(attacker.id)).toBe('built');
    expect(await claimsForOrder(attacker.id)).toHaveLength(0);
    await repo.submitTx(victim.id, bundle);
    expect(await advance(victim.id)).toBe('landed');
    const mine = await claimsForOrder(victim.id);
    expect(mine.map((c) => [c.kind, c.logIndex]).sort()).toEqual([
      ['deposit', 1],
      ['fee', 2],
      ['funding', 0],
    ]);
  }, 60_000);

  test('a funding Transfer another order already claimed never funds a deposit', () => {
    const id = hash32('claimed-funding');
    const h = chain.send({
      from: VICTIM,
      to: DEPOSITORY,
      logs: [
        logs.transfer(USDG, VICTIM, DEPOSITORY, AMOUNT),
        logs.deposit(DEPOSITORY, VICTIM, USDG, AMOUNT, id),
      ],
    });
    const fee = usdgVictimFee();
    const m = chain.mined;
    const sent = [h, fee].map((x) => ({ hash: x, tx: m.get(x)?.tx, receipt: m.get(x)?.receipt }) as Sent);
    const x: PaymentExpect = {
      chainId: 4663,
      payer: VICTIM,
      asset: 'USDG',
      usdg: USDG,
      rows: [{ orderId: 'ord_a', depositId: id, depository: DEPOSITORY, amount: AMOUNT }],
      fee: { amount: FEE, to: FEE_SAFE },
      contract: null,
      allowedDepositories: [DEPOSITORY],
    };
    expect(matchPayment(sent, x, () => false).ok).toBe(true);
    // the same logs, with the Transfer (log 0) held by another order's funding claim
    expect(matchPayment(sent, x, (tx, i) => tx.toLowerCase() === h.toLowerCase() && i === 0)).toMatchObject({
      ok: false,
      reason: 'deposit_mismatch',
    });
  });
});

describe('MON-L3: junk hints from another source do not push out a real ETH fee hint', () => {
  test('the buyer reports an ETH fee before it is mined; five junk hints later, the fee still lands the order', async () => {
    const o = await newOrder('eth-buyer', 'ETH');
    const dep = ethDeposit(VICTIM, o.depositId);
    const feeHash = nextHash(); // the buyer's wallet has sent it; it is not mined yet
    await repo.submitTx(o.id, [dep, feeHash], { source: 'buyer-net' });
    expect(await advance(o.id)).toBe('built');
    // someone who knows the order id posts junk from another network
    for (let i = 0; i < 5; i++) await repo.submitTx(o.id, hash32(`junk-${i}`), { source: 'other-net' });
    expect(hintSettings.max()).toBe(5);
    const fee = ethVictimFee();
    expect(fee).toBe(feeHash);
    expect(await advance(o.id)).toBe('landed');
  }, 60_000);

  test('the same source still has a window of PAYMENT_HINTS_MAX (its own oldest unproven hint goes first)', async () => {
    const o = await newOrder('one-source');
    for (let i = 0; i < 7; i++) await repo.submitTx(o.id, hash32(`h-${i}`), { source: 'net-a' });
    const rows = await getDb().select().from(paymentHints).where(eq(paymentHints.orderId, o.id));
    expect(rows.map((r) => r.txHash).sort()).toEqual(
      [2, 3, 4, 5, 6].map((i) => hash32(`h-${i}`).toLowerCase()).sort(),
    );
  });
});

describe('readLoose (pin): a failed transaction read fails closed, and the next pass lands the ETH order', () => {
  test('getTransaction throws once for the deposit, then answers', async () => {
    const o = await newOrder('eth-retry', 'ETH');
    const dep = ethDeposit(VICTIM, o.depositId);
    const fee = ethVictimFee();
    let failures = 1;
    const reader = chain.reader();
    orderDeps.receipts = () =>
      ({
        ...reader,
        getTransaction: async (a: { hash: Hex }) => {
          if (a.hash.toLowerCase() === dep.toLowerCase() && failures > 0) {
            failures -= 1;
            throw new Error('rpc timeout');
          }
          return reader.getTransaction(a);
        },
      }) as never;
    await repo.submitTx(o.id, [dep, fee]);
    expect(await advanceOnce(o.id)).toBe('built');
    expect(await status(o.id)).toBe('built');
    expect(await claimsForOrder(o.id)).toHaveLength(0);
    expect(failures).toBe(0);
    expect(await advance(o.id)).toBe('landed');
  }, 60_000);
});

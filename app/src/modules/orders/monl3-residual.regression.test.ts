// MON-L3 residual (final rescore of e8a18f5): the independent check's PoC (ic-monl3.audit-poc.test.ts), flipped to the
// safe outcome. Each case below failed on e8a18f5:
// - A: 40 junk hints from 40 sources filled the order's total, and the size tie dropped the buyer's newest source: the
//   buyer was told `stored: true` and kept 0 rows.
// - B: 20 junk posts in a minute used up the per-order hint budget and the buyer's report was not stored.
// Now the network that asked for the quote (orders.client_source) has reserved hint slots, its own post budget and is
// read first; every source has its own budget; a size tie drops the stalest source; `stored` is true only when kept.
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
import { hintSettings, liveHints } from './payments';
import * as repo from './repository';
import { FakeChain, logs } from './testchain';
import { closeOrdersQueue } from './worker';

const USDG = config.USDG_ADDRESS.toLowerCase() as `0x${string}`;
const DEPOSITORY = config.RELAY_ALLOWED_TARGETS[0]?.toLowerCase() as `0x${string}`;
const FEE_SAFE = '0x00000000000000000000000000000000000fee05' as const;
const VICTIM = '0x1111111111111111111111111111111111111111' as const;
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
const originalHintNow = hintSettings.now;

type Made = { id: string; depositId: Hex; invoiceId: string };

/** What a public quote builds with body.buyer = VICTIM (the route never checks who is asking). */
async function newOrder(tag: string, asset: 'USDG' | 'ETH' = 'USDG', clientSource?: string): Promise<Made> {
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
    ...(clientSource ? { clientSource } : {}),
    createdAt: now,
  } as CheckoutOrder);
  return { id, depositId, invoiceId: invoice.invoiceId };
}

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
  hintSettings.now = originalHintNow;
});
afterAll(async () => {
  Object.assign(orderDeps, original);
  orderSettings.checkout = originalCheckout;
  hintSettings.now = originalHintNow;
  await closeOrdersQueue();
  await closeDb();
  await closeRedis();
});

/** The hash FakeChain gives the n-th transaction from now (its hashes are deterministic per seed). */
const nextHash = (ahead = 1) => keccak256(toHex(`${seed}:tx:${chain.mined.size + ahead}`));

const BUYER_NET = 'buyer-net';
const hintsOf = async (id: string) => getDb().select().from(paymentHints).where(eq(paymentHints.orderId, id));

/** Posts one junk hint from each of `n` sources, moving the clock a minute every 15 posts (under every budget). */
async function junkSources(id: string, n: number, tag: string, clock: { t: number }) {
  for (let i = 0; i < n; i++) {
    if (i % 15 === 0) clock.t += 61_000;
    await repo.submitTx(id, hash32(`${tag}-${i}`), { source: `${tag}-net-${i}` });
  }
}

describe('MON-L3 residual A: many single-hint sources cannot push out the buyer hint', () => {
  test('PoC A flipped: 40 junk sources first, then the buyer (the quote network): stored, kept, the order lands', async () => {
    const o = await newOrder('prefill', 'ETH', BUYER_NET);
    const clock = { t: Date.now() };
    hintSettings.now = () => clock.t;
    await junkSources(o.id, hintSettings.total(), 'junk', clock);
    clock.t += 61_000;
    const dep = ethDeposit(VICTIM, o.depositId);
    const feeHash = nextHash();
    const r = await repo.submitTx(o.id, [dep, feeHash], { source: BUYER_NET });
    expect(r.stored).toBe(true);
    const buyerRows = (await hintsOf(o.id)).filter((x) => x.source === BUYER_NET).map((x) => x.txHash);
    expect(buyerRows).toContain(feeHash.toLowerCase());
    expect(ethVictimFee()).toBe(feeHash);
    hintSettings.now = () => now;
    expect(await advance(o.id)).toBe('landed');
  }, 120_000);

  test('80 more junk sources AFTER the buyer still cannot evict it (reserved slots), and it is read first', async () => {
    const o = await newOrder('after', 'ETH', BUYER_NET);
    const clock = { t: Date.now() };
    hintSettings.now = () => clock.t;
    const dep = ethDeposit(VICTIM, o.depositId);
    const feeHash = nextHash();
    expect((await repo.submitTx(o.id, [dep, feeHash], { source: BUYER_NET })).stored).toBe(true);
    await junkSources(o.id, hintSettings.total() * 2, 'late', clock);
    const rows = await hintsOf(o.id);
    expect(rows.filter((x) => x.source === BUYER_NET).map((x) => x.txHash)).toContain(feeHash.toLowerCase());
    expect(rows.filter((x) => x.source !== BUYER_NET).length).toBeLessThanOrEqual(hintSettings.total());
    const read = await liveHints({ orderId: o.id }, undefined, BUYER_NET);
    expect(read.slice(0, 2).every((h) => h.source === BUYER_NET)).toBe(true);
    expect(ethVictimFee()).toBe(feeHash);
    hintSettings.now = () => now;
    expect(await advance(o.id)).toBe('landed');
  }, 120_000);

  test('PoC A verbatim (no quote network known): a size tie now drops the stalest source, not the newest', async () => {
    const o = await newOrder('prefill-unknown', 'ETH');
    const clock = { t: Date.now() };
    hintSettings.now = () => clock.t;
    await junkSources(o.id, hintSettings.total(), 'junk', clock);
    clock.t += 61_000;
    const dep = ethDeposit(VICTIM, o.depositId);
    const feeHash = nextHash();
    const r = await repo.submitTx(o.id, [dep, feeHash], { source: BUYER_NET });
    const buyerRows = (await hintsOf(o.id)).filter((x) => x.source === BUYER_NET).map((x) => x.txHash);
    expect(buyerRows.includes(feeHash.toLowerCase())).toBe(true);
    expect(r.stored).toBe(true);
  }, 120_000);
});

describe('MON-L3 residual B: other sources cannot use up the buyer hint budget', () => {
  test('PoC B flipped: 20 junk posts in the minute, then the buyer report is stored', async () => {
    const o = await newOrder('budget', 'ETH', BUYER_NET);
    const t = Date.now();
    hintSettings.now = () => t;
    for (let i = 0; i < 20; i++) await repo.submitTx(o.id, hash32(`j-${i}`), { source: `n-${i % 3}` });
    const dep = ethDeposit(VICTIM, o.depositId);
    const feeHash = nextHash();
    const r = await repo.submitTx(o.id, [dep, feeHash], { source: BUYER_NET });
    expect(r.stored).toBe(true);
  }, 60_000);

  test('PoC B verbatim (no quote network known): each source has its own budget, so the buyer is stored', async () => {
    const o = await newOrder('budget-unknown', 'ETH');
    const t = Date.now();
    hintSettings.now = () => t;
    for (let i = 0; i < 20; i++) await repo.submitTx(o.id, hash32(`j-${i}`), { source: `n-${i % 3}` });
    const r = await repo.submitTx(o.id, [ethDeposit(VICTIM, o.depositId), nextHash()], { source: BUYER_NET });
    expect(r.stored).toBe(true);
  }, 60_000);

  test('strangers past the shared per-order ceiling in one minute still do not block the quote network', async () => {
    const o = await newOrder('flood', 'ETH', BUYER_NET);
    const t = Date.now();
    hintSettings.now = () => t;
    const cap = hintSettings.othersPerMin();
    let refused = 0;
    for (let i = 0; i < cap + 10; i++)
      if (!(await repo.submitTx(o.id, hash32(`f-${i}`), { source: `f-net-${i % 40}` })).stored) refused++;
    expect(refused).toBe(10); // the strangers' shared ceiling holds
    const r = await repo.submitTx(o.id, [ethDeposit(VICTIM, o.depositId), nextHash()], { source: BUYER_NET });
    expect(r.stored).toBe(true);
  }, 120_000);

  test('one source past its own per-minute budget is told stored: false (never a false stored)', async () => {
    const o = await newOrder('own-budget', 'ETH', BUYER_NET);
    const t = Date.now();
    hintSettings.now = () => t;
    const per = hintSettings.perSourcePerMin();
    for (let i = 0; i < per; i++)
      expect((await repo.submitTx(o.id, hash32(`s-${i}`), { source: 'net-x' })).stored).toBe(true);
    const over = await repo.submitTx(o.id, hash32('s-over'), { source: 'net-x' });
    expect(over.stored).toBe(false);
    expect((await hintsOf(o.id)).some((h) => h.txHash === hash32('s-over').toLowerCase())).toBe(false);
  }, 60_000);
});

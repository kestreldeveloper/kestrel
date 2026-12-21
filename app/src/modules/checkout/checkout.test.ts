// biome-ignore-all lint/style/noNonNullAssertion: the fixture's step and item indexes are fixed
// biome-ignore-all lint/suspicious/noExplicitAny: tests tamper with the raw Relay order on purpose
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex } from 'viem';
import fixture from '../../../test/fixtures/relay-quote-usdg-bsc';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { orders } from '../../db/schema';
import { hintSource } from '../../lib/ratelimit';
import { closeRedis, getRedis } from '../../lib/redis';
import { type Call, DecodeRefused, decodeCheckoutBatch } from '../../shared/decode';
import { BSC_CHAIN_ID, BSC_USDT } from '../provider/mock';
import { quoteInvoicePay, type RelayQuote, RelayQuoteResponse, relayDeps } from '../relay/client';
import { assertQuoteIsSafe, depositoryAbi, type QuoteExpect, QuoteRefused } from './guard';
import { view } from './routes';
import { checkoutSettings, createCheckout, getCheckout, kestrelFee } from './service';

const USDG = config.USDG_ADDRESS.toLowerCase();
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const FEE_SAFE = '0x3333333333333333333333333333333333333333';
const BUYER = '0x1111111111111111111111111111111111111111';
const INVOICE_ADDR = '0x2222222222222222222222222222222222222222';
const clone = <T>(x: T): T => structuredClone(x);
const base = () => RelayQuoteResponse.parse(clone(fixture));

/** Rebuild the live quote for another buyer, invoice address and amount, re-encoding the calls the way Relay does. */
function quoteFor(p: { buyer: string; recipient: string; outUnits: bigint; amountIn: bigint }): RelayQuote {
  const q = base() as RelayQuote & { protocol: { v2: any } };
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
  const [approve, deposit] = q.steps.map((s) => s.items[0]!.data);
  approve!.data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'approve',
    args: [DEPOSITORY, p.amountIn],
  });
  deposit!.data = encodeFunctionData({
    abi: depositoryAbi,
    functionName: 'depositErc20',
    args: [p.buyer as Hex, USDG as Hex, p.amountIn, v2.orderId],
  });
  return q;
}

const expectFor = (over: Partial<QuoteExpect> = {}): QuoteExpect => ({
  buyer: BUYER,
  originChainId: 4663,
  originCurrency: USDG,
  recipient: INVOICE_ADDR,
  destChainId: 56,
  destCurrency: BSC_USDT,
  outUnits: 52_250_000_000_000_000_000n,
  maxIn: 53_500_000n,
  allowedTargets: [DEPOSITORY],
  ...over,
});

function refused(fn: () => unknown, why: string) {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(QuoteRefused);
  expect((err as QuoteRefused).why).toBe(why);
}

describe('quote guard on the live 2026-12-19 Relay quote', () => {
  test('the untouched quote passes and returns the deposit bound to the order', () => {
    const c = assertQuoteIsSafe(base(), expectFor());
    expect(c.amountIn).toBe(52_292_641n);
    expect(c.depository).toBe(DEPOSITORY);
    expect(c.requestId).toMatch(/^0x[0-9a-f]{64}$/);
  });
  test('a quote dearer than the cap is refused', () => {
    refused(() => assertQuoteIsSafe(base(), expectFor({ maxIn: 52_000_000n })), 'input above the cap');
  });
  test('another buyer cannot be the depositor', () => {
    refused(
      () => assertQuoteIsSafe(base(), expectFor({ buyer: '0x9999999999999999999999999999999999999999' })),
      'deposit depositor is not the buyer',
    );
  });
  test('output below the invoice is refused', () => {
    refused(
      () => assertQuoteIsSafe(base(), expectFor({ outUnits: 52_250_000_000_000_000_001n })),
      'output below the invoice',
    );
  });
  test('an order paying someone else is refused even when the echo is right', () => {
    const q = base() as any;
    q.protocol.v2.orderData.output.payments[0].recipient = '0x9999999999999999999999999999999999999999';
    refused(() => assertQuoteIsSafe(q, expectFor()), 'order recipient differs');
  });
  test('an origin refund to a third party is refused', () => {
    const q = base() as any;
    q.protocol.v2.orderData.inputs[0].refunds[0].recipient = '0x9999999999999999999999999999999999999999';
    refused(() => assertQuoteIsSafe(q, expectFor()), 'order refunds to a third party');
  });
  test('an unknown contract, native value, other chain and a second deposit are refused', () => {
    const a = base();
    a.steps[1]!.items[0]!.data.to = '0x9999999999999999999999999999999999999999';
    refused(() => assertQuoteIsSafe(a, expectFor()), 'call to an unknown contract');
    const b = base();
    b.steps[1]!.items[0]!.data.value = '1';
    refused(() => assertQuoteIsSafe(b, expectFor()), 'sends native value');
    const c = base();
    c.steps[0]!.items[0]!.data.chainId = 1;
    refused(() => assertQuoteIsSafe(c, expectFor()), 'call on another chain');
    const d = base();
    d.steps[1]!.items.push(clone(d.steps[1]!.items[0]!));
    refused(() => assertQuoteIsSafe(d, expectFor()), 'not exactly one deposit call');
  });
  test('an approve above the input or to another spender is refused', () => {
    const a = base();
    a.steps[0]!.items[0]!.data.data = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [DEPOSITORY, 2n ** 255n],
    });
    refused(() => assertQuoteIsSafe(a, expectFor()), 'approve above the input');
    const b = base();
    b.steps[0]!.items[0]!.data.data = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: ['0x9999999999999999999999999999999999999999', 1n],
    });
    refused(() => assertQuoteIsSafe(b, expectFor()), 'approve for an unknown spender');
  });
  test('a USDG transfer inside the quote is refused', () => {
    const q = base();
    q.steps[0]!.items[0]!.data.data = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'transfer',
      args: [DEPOSITORY, 1n],
    });
    refused(() => assertQuoteIsSafe(q, expectFor()), 'token call other than approve');
  });
  test('a missing order is refused', () => {
    const q = base() as any;
    delete q.protocol;
    refused(() => assertQuoteIsSafe(q, expectFor()), 'order missing or not a single plain payment');
  });
});

describe('decode before sign', () => {
  const allowed = {
    buyer: BUYER,
    usdg: USDG,
    depositories: [DEPOSITORY],
    feeSafe: FEE_SAFE,
    depositId: (base() as RelayQuote & { protocol: { v2: { orderId: string } } }).protocol.v2.orderId,
  };
  const batch = (fee = 750_000n): Call[] => {
    const q = base();
    return [
      ...q.steps.map((s) => ({
        to: s.items[0]!.data.to as Hex,
        data: s.items[0]!.data.data as Hex,
        value: 0n,
      })),
      {
        to: USDG as Hex,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FEE_SAFE, fee] }),
        value: 0n,
      },
    ];
  };
  const why = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(DecodeRefused);
      return (e as DecodeRefused).why;
    }
    return 'passed';
  };
  test('the real batch decodes to the total shown', () => {
    const d = decodeCheckoutBatch(batch(), allowed, 53_042_641n);
    expect(d.totalOut).toBe(53_042_641n);
    expect(d.lines.map((l) => l.kind)).toEqual(['approve', 'deposit', 'fee']);
  });
  test('refuses more than shown, a fee to another address, ETH, or an unknown call', () => {
    expect(why(() => decodeCheckoutBatch(batch(), allowed, 53_042_640n))).toBe('more than the total shown');
    const other = batch();
    other[2]!.data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [DEPOSITORY, 1n] });
    expect(why(() => decodeCheckoutBatch(other, allowed, 10n ** 12n))).toBe(
      'USDG sent to an unknown address',
    );
    const eth = batch();
    eth[1]!.value = 1n;
    expect(why(() => decodeCheckoutBatch(eth, allowed, 10n ** 12n))).toBe('sends ETH');
    const unknown = batch();
    unknown[1]!.to = FEE_SAFE;
    expect(why(() => decodeCheckoutBatch(unknown, allowed, 10n ** 12n))).toBe('call to an unknown contract');
    const forOther = batch();
    forOther[1]!.data = encodeFunctionData({
      abi: depositoryAbi,
      functionName: 'depositErc20',
      args: [FEE_SAFE, USDG as Hex, 1n, `0x${'00'.repeat(32)}`],
    });
    expect(why(() => decodeCheckoutBatch(forOther, allowed, 10n ** 12n))).toBe('deposit for someone else');
  });
});

describe('checkout service and routes (mock provider, stubbed Relay)', () => {
  const realFetch = relayDeps.fetch;
  const realSafe = checkoutSettings.feeSafe;
  let relayExtra = 40_000n;
  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE audit_log, refunds, receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
    );
    const redis = getRedis();
    const keys = [
      ...(await redis.keys('checkout:*')),
      ...(await redis.keys('provider:*')),
      ...(await redis.keys('fraud:vel:*')),
    ];
    if (keys.length) await redis.del(...keys);
    checkoutSettings.feeSafe = () => FEE_SAFE;
    relayExtra = 40_000n;
    relayDeps.fetch = async (_url, init) => {
      const b = JSON.parse(String(init?.body));
      expect(b.tradeType).toBe('EXACT_OUTPUT');
      expect(b.refundTo).toBe(b.user);
      const out = BigInt(b.amount);
      const q = quoteFor({
        buyer: b.user,
        recipient: b.recipient,
        outUnits: out,
        amountIn: out / 10n ** 12n + relayExtra,
      });
      return new Response(JSON.stringify(q), { status: 200 });
    };
  });
  afterEach(() => {
    relayDeps.fetch = realFetch;
    checkoutSettings.feeSafe = realSafe;
  });
  beforeAll(() => runMigrations(config.DATABASE_URL));
  afterAll(closeRedis);
  afterAll(closeDb);

  const req = {
    buyer: BUYER as Hex,
    productId: 'visa-us-virtual',
    amountMicros: 50_000_000n,
    recipientEmail: 'a@b.co',
  };

  test('builds one recorded batch: approve, deposit, fee; every fee shown', async () => {
    const o = await createCheckout(req);
    // card 50 + provider 2.5% + 1 USD = 52.25 wholesale; Relay 0.04; Kestrel 1.5% = 0.75
    expect(o.providerFeeMicros).toBe('2250000');
    expect(o.relayFeeMicros).toBe('40000');
    expect(o.kestrelFeeMicros).toBe(kestrelFee(50_000_000n, 150).toString());
    expect(o.totalMicros).toBe('53040000');
    expect(o.calls).toHaveLength(3);
    expect(o.lockedUntil - o.createdAt).toBe(config.PRICE_LOCK_SEC * 1000);
    expect((await getCheckout(o.orderId))?.batchHash).toBe(o.batchHash);
    const d = decodeCheckoutBatch(
      o.calls.map((c) => ({ ...c, value: BigInt(c.value) })),
      { buyer: BUYER, usdg: USDG, depositories: [DEPOSITORY], feeSafe: FEE_SAFE, depositId: o.depositId },
      BigInt(o.totalMicros),
    );
    expect(d.totalOut).toBe(53_040_000n);
  });
  test('MON-L3: the order keeps the hint source of the network that asked for the quote (never shown)', async () => {
    const o = await createCheckout({ ...req, ip: '203.0.113.7' });
    const [row] = await getDb().select().from(orders).where(eq(orders.id, o.orderId));
    expect(row?.clientSource).toBe(hintSource('203.0.113.7'));
    expect(JSON.stringify(view(o))).not.toContain(hintSource('203.0.113.7'));
  });
  test('a Relay quote above the cap is refused with a plain message and nothing is recorded', async () => {
    relayExtra = 5_000_000n;
    await expect(createCheckout(req)).rejects.toThrow('did not pass our checks');
    expect(await getRedis().keys('checkout:order:*')).toEqual([]);
  });
  test('an invoice with under 10 minutes left is refused', async () => {
    const realNow = checkoutSettings.now;
    checkoutSettings.now = () => Date.now() + 21 * 60_000;
    try {
      await expect(createCheckout(req)).rejects.toThrow('expires too soon');
    } finally {
      checkoutSettings.now = realNow;
    }
  });
  test('closed until the fee Safe is set; bad email refused', async () => {
    checkoutSettings.feeSafe = () => undefined as unknown as string;
    await expect(createCheckout(req)).rejects.toThrow('not open yet');
    checkoutSettings.feeSafe = () => FEE_SAFE;
    await expect(createCheckout({ ...req, recipientEmail: 'nope' })).rejects.toThrow('email');
  });
  test('POST /v1/checkout/quote then GET returns the same batch, no-store', async () => {
    const app = createApp();
    const res = await app.request('/v1/checkout/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        buyer: BUYER,
        productId: 'visa-us-virtual',
        amountUsd: '50',
        recipientEmail: 'a@b.co',
      }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { orderId: string; batchHash: string; fees: { totalMicros: string } };
    expect(body.fees.totalMicros).toBe('53040000');
    const got = await app.request(`/v1/checkout/${body.orderId}`);
    expect(((await got.json()) as { batchHash: string }).batchHash).toBe(body.batchHash);
    expect((await app.request('/v1/checkout/ord_nope')).status).toBe(404);
    const bad = await app.request('/v1/checkout/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"amountUsd":"1e9"}',
    });
    expect(bad.status).toBe(400);
    // the checkout POSTs read JSON only (review r2): the same body as text is refused
    const asText = await app.request('/v1/checkout/quote', { method: 'POST', body: '{"amountUsd":"1e9"}' });
    expect(asText.status).toBe(415);
    const submit = (id: string, body: unknown) =>
      app.request(`/v1/checkout/${id}/submitted`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const tx = `0x${'ab'.repeat(32)}`; // not-a-key
    expect((await submit(body.orderId, { txHashes: ['0x12'] })).status).toBe(400);
    expect((await submit('ord_nope', { txHashes: [tx] })).status).toBe(404);
    const ok = await submit(body.orderId, { txHashes: [tx] });
    expect(ok.status).toBe(202);
    expect(((await ok.json()) as { duplicate: boolean }).duplicate).toBe(false);
    expect(
      ((await (await submit(body.orderId, { txHashes: [tx] })).json()) as { duplicate: boolean }).duplicate,
    ).toBe(true);
  });
});

describe.if(process.env.RELAY_LIVE === '1')('live Relay (RELAY_LIVE=1)', () => {
  test('a fresh live quote to a BNB Chain invoice passes the guard', async () => {
    const q = await quoteInvoicePay({
      user: BUYER,
      recipient: INVOICE_ADDR,
      destChainId: BSC_CHAIN_ID,
      destCurrency: BSC_USDT,
      outUnits: 20_000_000_000_000_000_000n,
    });
    const c = assertQuoteIsSafe(q, expectFor({ outUnits: 20_000_000_000_000_000_000n, maxIn: 22_200_000n }));
    expect(c.amountIn > 20_000_000n).toBe(true);
  });
});

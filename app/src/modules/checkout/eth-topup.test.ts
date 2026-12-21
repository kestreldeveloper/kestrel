// biome-ignore-all lint/style/noNonNullAssertion: the fixture's step and item indexes are fixed
// biome-ignore-all lint/suspicious/noExplicitAny: tests tamper with the raw Relay order on purpose
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { encodeFunctionData, erc20Abi, type Hex } from 'viem';
import ethFixture from '../../../test/fixtures/relay-quote-eth-bsc';
import topupFixture from '../../../test/fixtures/relay-quote-topup-arbitrum';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { closeRedis, getRedis } from '../../lib/redis';
import { DecodeRefused, decodeCheckoutBatch } from '../../shared/decode';
import { BSC_USDT } from '../provider/mock';
import { NATIVE, normaliseQuote, type RelayQuote, RelayQuoteResponse, relayDeps } from '../relay/client';
import { assertQuoteIsSafe, depositoryAbi, QuoteRefused } from './guard';
import { ethUsdPrice8, microsToWeiUp, priceDeps, pricesAgree, relayUsdMicros, weiToMicros } from './price';
import { checkoutSettings, createCheckout } from './service';
import { TOPUP_SOURCES } from './topup';

const USDG = config.USDG_ADDRESS.toLowerCase();
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const FEE_SAFE = '0x3333333333333333333333333333333333333333';
const BUYER = '0x1111111111111111111111111111111111111111';
const INVOICE_ADDR = '0x2222222222222222222222222222222222222222';
const ARB_USDC = TOPUP_SOURCES[42161]!.token;
const PRICE8 = 154_871_434_987n; // live Chainlink ETH/USD on 4663, 2026-12-19
const eth = () => RelayQuoteResponse.parse(structuredClone(ethFixture));
const topup = () => RelayQuoteResponse.parse(structuredClone(topupFixture));

function why(fn: () => unknown, cls: new (...a: any[]) => Error = QuoteRefused) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(cls);
    return (e as any).why as string;
  }
  return 'passed';
}

const ethExpect = (over = {}) => ({
  buyer: BUYER,
  originChainId: 4663,
  originCurrency: NATIVE,
  recipient: INVOICE_ADDR,
  destChainId: 56,
  destCurrency: BSC_USDT,
  outUnits: 52_250_000_000_000_000_000n,
  maxIn: 35_000_000_000_000_000n,
  allowedTargets: [DEPOSITORY],
  ...over,
});

describe('ETH quote guard on the live quote', () => {
  test('one native deposit carrying exactly the input passes', () => {
    const c = assertQuoteIsSafe(eth(), ethExpect());
    expect(c.native).toBe(true);
    expect(c.amountIn).toBe(33_815_285_386_836_164n);
    expect(c.deposit.value).toBe(c.amountIn);
  });
  test('value different from the input, another depositor, an ETH cap, a token deposit are refused', () => {
    const a = eth();
    a.steps[0]!.items[0]!.data.value = '1';
    expect(why(() => assertQuoteIsSafe(a, ethExpect()))).toBe('native value is not the input');
    expect(why(() => assertQuoteIsSafe(eth(), ethExpect({ buyer: FEE_SAFE })))).toBe(
      'deposit depositor is not the buyer',
    );
    expect(why(() => assertQuoteIsSafe(eth(), ethExpect({ maxIn: 33_000_000_000_000_000n })))).toBe(
      'input above the cap',
    );
    const b = eth();
    b.steps[0]!.items[0]!.data.data = encodeFunctionData({
      abi: depositoryAbi,
      functionName: 'depositErc20',
      args: [BUYER, USDG as Hex, 1n, `0x${'00'.repeat(32)}`],
    });
    expect(why(() => assertQuoteIsSafe(b, ethExpect()))).toBe('ETH payment is not a native deposit');
  });
  test('an ETH quote checked as a USDG quote is refused', () => {
    expect(why(() => assertQuoteIsSafe(eth(), ethExpect({ originCurrency: USDG })))).toBe(
      'sends native value',
    );
  });
});

describe('top-up guard on the live Arbitrum quote', () => {
  const e = (over = {}) => ({
    buyer: BUYER,
    originChainId: 42161,
    originCurrency: ARB_USDC,
    recipient: BUYER,
    destChainId: 4663,
    destCurrency: USDG,
    outUnits: 53_040_000n,
    maxIn: 55_000_000n,
    allowedTargets: [DEPOSITORY],
    ...over,
  });
  test('approve + deposit on Arbitrum paying USDG to the buyer passes', () => {
    expect(assertQuoteIsSafe(topup(), e()).amountIn).toBe(53_094_058n);
  });
  test('USDG to anyone but the buyer, or a call on Robinhood Chain, is refused', () => {
    expect(why(() => assertQuoteIsSafe(topup(), e({ recipient: FEE_SAFE })))).toBe(
      'recipient is not the invoice address',
    );
    expect(why(() => assertQuoteIsSafe(topup(), e({ originChainId: 4663 })))).toBe('call on another chain');
  });
});

describe('Relay v3 response shape', () => {
  test('steps[].data and a top-level requestId are normalised to one shape', () => {
    const v2 = topup() as any;
    const v3 = {
      ...v2,
      requestId: v2.steps[0].requestId,
      steps: v2.steps.map((s: any) => ({ id: s.id, kind: s.kind, data: s.items[0].data })),
    };
    const q = RelayQuoteResponse.parse(normaliseQuote(v3));
    expect(q.steps[1]!.items[0]!.data.to).toBe(DEPOSITORY);
    expect(q.steps[0]!.requestId).toBe(v2.steps[0].requestId);
  });
});

describe('ETH price', () => {
  const realRead = priceDeps.read;
  afterEach(() => {
    priceDeps.read = realRead;
  });
  test('unit maths rounds the right way', () => {
    expect(weiToMicros(10n ** 18n, PRICE8)).toBe(1_548_714_349n);
    const w = microsToWeiUp(750_000n, PRICE8);
    expect(weiToMicros(w, PRICE8) >= 749_999n).toBe(true);
    expect(relayUsdMicros('52.401679')).toBe(52_401_679n);
    expect(relayUsdMicros('1e5')).toBeNull();
  });
  test('the live Relay price and Chainlink agree within 0.5%; 1% apart does not', () => {
    const cl = weiToMicros(33_815_285_386_836_164n, PRICE8);
    expect(pricesAgree(cl, 52_401_679n)).toBe(true);
    expect(pricesAgree(cl, (cl * 101n) / 100n)).toBe(false);
  });
  test('a stale, zero or unreadable feed fails closed', async () => {
    const now = BigInt(Math.floor(Date.now() / 1000));
    priceDeps.read = async () => ({ answer: PRICE8, updatedAt: now - 7200n });
    await expect(ethUsdPrice8()).rejects.toThrow('out of date');
    priceDeps.read = async () => ({ answer: 0n, updatedAt: now });
    await expect(ethUsdPrice8()).rejects.toThrow('out of date');
    priceDeps.read = async () => {
      throw new Error('rpc down');
    };
    await expect(ethUsdPrice8()).rejects.toThrow('unavailable');
    priceDeps.read = async () => ({ answer: PRICE8, updatedAt: now - 60n });
    expect(await ethUsdPrice8()).toBe(PRICE8);
  });
});

describe('ETH decode before sign', () => {
  const allowed = {
    buyer: BUYER,
    usdg: USDG,
    depositories: [DEPOSITORY],
    feeSafe: FEE_SAFE,
    depositId: (eth() as RelayQuote & { protocol: { v2: { orderId: string } } }).protocol.v2.orderId,
  };
  const dep = () => eth().steps[0]!.items[0]!.data;
  const batch = () => [
    { to: DEPOSITORY as Hex, data: dep().data as Hex, value: 33_815_285_386_836_164n },
    { to: FEE_SAFE as Hex, data: '0x' as Hex, value: 484_000_000_000_000n },
  ];
  test('deposit + ETH fee decodes to the total shown', () => {
    expect(decodeCheckoutBatch(batch(), allowed, 34_299_285_386_836_164n, 'ETH').totalOut).toBe(
      34_299_285_386_836_164n,
    );
  });
  test('refuses ETH to another address, a token call, a call with data to the Safe, or more than shown', () => {
    const a = batch();
    a[1]!.to = BUYER as Hex;
    expect(why(() => decodeCheckoutBatch(a, allowed, 10n ** 20n, 'ETH'), DecodeRefused)).toBe(
      'call to an unknown contract',
    );
    const b = batch();
    b.push({
      to: USDG as Hex,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEPOSITORY, 1n] }),
      value: 0n,
    });
    expect(why(() => decodeCheckoutBatch(b, allowed, 10n ** 20n, 'ETH'), DecodeRefused)).toBe(
      'call to an unknown contract',
    );
    const c = batch();
    c[1]!.data = '0x12345678';
    expect(why(() => decodeCheckoutBatch(c, allowed, 10n ** 20n, 'ETH'), DecodeRefused)).toBe(
      'unexpected call to the fee Safe',
    );
    expect(why(() => decodeCheckoutBatch(batch(), allowed, 1n, 'ETH'), DecodeRefused)).toBe(
      'more than the total shown',
    );
  });
});

describe('ETH checkout and top-up through the API (mock provider, stubbed Relay and Chainlink)', () => {
  const realFetch = relayDeps.fetch;
  const realSafe = checkoutSettings.feeSafe;
  const realRead = priceDeps.read;
  let usdSkewBps = 0n;
  beforeEach(async () => {
    await getDb().execute(
      sql`TRUNCATE audit_log, refunds, receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
    );
    const keys = [
      ...(await getRedis().keys('checkout:*')),
      ...(await getRedis().keys('provider:*')),
      ...(await getRedis().keys('fraud:vel:*')),
    ];
    if (keys.length) await getRedis().del(...keys);
    checkoutSettings.feeSafe = () => FEE_SAFE;
    usdSkewBps = 0n;
    priceDeps.read = async () => ({ answer: PRICE8, updatedAt: BigInt(Math.floor(Date.now() / 1000)) - 30n });
    relayDeps.fetch = async (_url, init) => {
      const b = JSON.parse(String(init?.body));
      if (b.originChainId === 42161) {
        const q = topup() as any;
        return new Response(JSON.stringify(q), { status: 200 });
      }
      const q = eth() as RelayQuote & { protocol: { v2: any } };
      const v2 = q.protocol.v2;
      const out = BigInt(b.amount);
      const usdIn = out / 10n ** 12n + 40_000n;
      const wei = (usdIn * 10n ** 20n) / PRICE8;
      q.details.recipient = b.recipient;
      q.details.currencyIn.amount = wei.toString();
      const relayUsd = (usdIn * (10_000n + usdSkewBps)) / 10_000n;
      (q.details.currencyIn as any).amountUsd =
        `${relayUsd / 1_000_000n}.${(relayUsd % 1_000_000n).toString().padStart(6, '0')}`;
      q.details.currencyOut.amount = out.toString();
      v2.paymentDetails.amount = wei.toString();
      v2.orderData.inputs[0].payment.amount = wei.toString();
      for (const r of v2.orderData.inputs[0].refunds)
        r.recipient = r.chainId === 'robinhood' ? b.user : b.recipient;
      v2.orderData.output.payments[0].recipient = b.recipient;
      v2.orderData.output.payments[0].minimumAmount = out.toString();
      const d = q.steps[0]!.items[0]!.data;
      d.value = wei.toString();
      d.data = encodeFunctionData({
        abi: depositoryAbi,
        functionName: 'depositNative',
        args: [b.user, v2.orderId],
      });
      return new Response(JSON.stringify(q), { status: 200 });
    };
  });
  afterEach(() => {
    relayDeps.fetch = realFetch;
    checkoutSettings.feeSafe = realSafe;
    priceDeps.read = realRead;
  });
  beforeAll(() => runMigrations(config.DATABASE_URL));
  afterAll(closeRedis);
  afterAll(closeDb);

  const req = {
    buyer: BUYER as Hex,
    productId: 'visa-us-virtual',
    amountMicros: 50_000_000n,
    recipientEmail: 'a@b.co',
    payWith: 'ETH' as const,
  };
  test('builds a native deposit + ETH fee batch the site check accepts', async () => {
    const o = await createCheckout(req);
    expect(o.payWith).toBe('ETH');
    expect(o.calls).toHaveLength(2);
    expect(o.calls[1]!.to).toBe(FEE_SAFE);
    expect(o.ethUsdPrice8).toBe(PRICE8.toString());
    const d = decodeCheckoutBatch(
      o.calls.map((c) => ({ ...c, value: BigInt(c.value) })),
      { buyer: BUYER, usdg: USDG, depositories: [DEPOSITORY], feeSafe: FEE_SAFE, depositId: o.depositId },
      BigInt(o.total),
      'ETH',
    );
    expect(d.totalOut).toBe(BigInt(o.total));
    // about 53.04 USD in total at the Chainlink price
    expect(Number(o.totalMicros) / 1e6).toBeCloseTo(53.04, 1);
  });
  test('Relay and Chainlink 1% apart: re-quote, nothing recorded', async () => {
    usdSkewBps = 100n;
    await expect(createCheckout(req)).rejects.toThrow('ETH price moved');
    expect(await getRedis().keys('checkout:order:*')).toEqual([]);
  });
  test('catalog, ETH quote and Arbitrum top-up routes', async () => {
    const app = createApp();
    const cat = (await (await app.request('/v1/catalog')).json()) as any;
    expect(cat.products.length).toBeGreaterThan(0);
    expect(cat.topupSources.map((s: any) => s.chainId).sort((a: number, b: number) => a - b)).toEqual([
      1, 56, 8453, 42161,
    ]);
    const q = await app.request('/v1/checkout/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        buyer: BUYER,
        productId: 'visa-us-virtual',
        amountUsd: '50',
        recipientEmail: 'a@b.co',
        payWith: 'ETH',
      }),
    });
    expect(q.status).toBe(201);
    expect(((await q.json()) as any).pay.asset).toBe('ETH');
    const t = await app.request('/v1/topup/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ buyer: BUYER, originChainId: 42161, amountUsd: '53.04' }),
    });
    expect(t.status).toBe(201);
    const tb = (await t.json()) as any;
    expect(tb.calls.map((c: any) => c.chainId)).toEqual([42161, 42161]);
    expect((await app.request(`/v1/topup/${tb.topupId}`)).status).toBe(200);
    const bad = await app.request('/v1/topup/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ buyer: BUYER, originChainId: 10, amountUsd: '50' }),
    });
    expect(bad.status).toBe(400);
  });
});

// biome-ignore-all lint/style/noNonNullAssertion: the fixture's step and item indexes are fixed
// biome-ignore-all lint/suspicious/noExplicitAny: tests rewrite the raw Relay order on purpose
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { decodeFunctionData, encodeFunctionData, erc20Abi, type Hex, hashDomain, pad } from 'viem';
import fixture from '../../../test/fixtures/relay-quote-usdg-bsc';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { closeRedis, getRedis } from '../../lib/redis';
import { checkoutPayAbi, contractFromWire, decodeCheckoutBatch } from '../../shared/decode';
import { type RelayQuote, RelayQuoteResponse, relayDeps } from '../relay/client';
import { contractDeps, hashOrder, orderIdBytes32, resetPermitDomainCache } from './contract';
import { depositoryAbi } from './guard';
import { checkoutSettings, createCheckout } from './service';

const USDG = config.USDG_ADDRESS.toLowerCase();
const DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const FEE_SAFE = '0x3333333333333333333333333333333333333333';
const BUYER = '0x1111111111111111111111111111111111111111';
const CHECKOUT = '0x00000000000000000000000000000000c0ffee01';
const DOMAIN = { name: 'Global Dollar', version: '1', chainId: 4663n, verifyingContract: USDG as Hex };
const SEPARATOR = hashDomain({
  domain: DOMAIN,
  types: {
    EIP712Domain: [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' },
    ],
  },
});

function quoteFor(p: { buyer: string; recipient: string; outUnits: bigint; amountIn: bigint }): RelayQuote {
  const q = RelayQuoteResponse.parse(structuredClone(fixture)) as RelayQuote & { protocol: { v2: any } };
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

describe('checkout service: KestrelCheckout section', () => {
  const realFetch = relayDeps.fetch;
  const realSafe = checkoutSettings.feeSafe;
  const realDeps = { ...contractDeps };
  let separator: Hex = SEPARATOR;
  beforeAll(() => runMigrations(config.DATABASE_URL));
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
    relayDeps.fetch = async (_url, init) => {
      const b = JSON.parse(String(init?.body));
      const out = BigInt(b.amount);
      const q = quoteFor({
        buyer: b.user,
        recipient: b.recipient,
        outUnits: out,
        amountIn: out / 10n ** 12n + 40_000n,
      });
      return new Response(JSON.stringify(q), { status: 200 });
    };
    separator = SEPARATOR;
    resetPermitDomainCache();
    contractDeps.checkout = () => CHECKOUT;
    contractDeps.read = (async (fn: string) =>
      fn === 'name'
        ? 'Global Dollar'
        : fn === 'DOMAIN_SEPARATOR'
          ? separator
          : 7n) as typeof contractDeps.read;
  });
  afterEach(() => {
    relayDeps.fetch = realFetch;
    checkoutSettings.feeSafe = realSafe;
    Object.assign(contractDeps, realDeps);
    resetPermitDomainCache();
  });
  afterAll(closeRedis);
  afterAll(closeDb);

  const req = {
    buyer: BUYER as Hex,
    productId: 'visa-us-virtual',
    amountMicros: 50_000_000n,
    recipientEmail: 'a@b.co',
  };

  test('a USDG order carries the order, its hash, the permit and the call template; both paths decode', async () => {
    const o = await createCheckout(req);
    const c = o.contract!;
    expect(c.address).toBe(CHECKOUT);
    expect(o.calls).toHaveLength(3); // the batch is still offered
    const depositId = (
      decodeFunctionData({ abi: depositoryAbi, data: o.calls[1]!.data }).args as readonly unknown[]
    )[3] as string;
    expect(c.order).toEqual({
      orderId: orderIdBytes32(o.orderId),
      relayRequestId: depositId.toLowerCase(),
      payer: BUYER,
      depository: DEPOSITORY,
      depositAmount: o.amountIn,
      feeAmount: o.kestrelFeeMicros,
      feeSafe: FEE_SAFE,
      deadline: Math.floor(o.lockedUntil / 1000).toString(),
    });
    const mode = contractFromWire({ order: c.order, permitTypedData: c.permitTypedData });
    expect(c.orderHash).toBe(hashOrder(mode.order));
    expect(c.permitTypedData.domain).toEqual({
      name: 'Global Dollar',
      version: '1',
      chainId: 4663,
      verifyingContract: USDG,
    });
    expect(c.permitTypedData.message).toEqual({
      owner: BUYER,
      spender: CHECKOUT,
      value: o.total,
      nonce: '7',
      deadline: c.order.deadline,
    });
    const args = decodeFunctionData({ abi: checkoutPayAbi, data: c.call.data }).args;
    expect(args[2]).toBe(0);
    expect(args[3]).toBe(pad('0x00', { size: 32 }));
    const allowed = {
      buyer: BUYER,
      usdg: USDG,
      depositories: [DEPOSITORY],
      feeSafe: FEE_SAFE,
      checkout: CHECKOUT,
    };
    const d = decodeCheckoutBatch([{ ...c.call, value: 0n }], allowed, BigInt(o.total), 'USDG', mode);
    expect(d.totalOut).toBe(BigInt(o.total));
  });
  test('GET /v1/checkout/:id returns the contract section', async () => {
    const o = await createCheckout(req);
    const res = await createApp().request(`/v1/checkout/${o.orderId}`);
    const body = (await res.json()) as { contract?: { orderHash: string } };
    expect(body.contract?.orderHash).toBe(o.contract!.orderHash);
  });
  test('a USDG domain that does not match DOMAIN_SEPARATOR() leaves the contract path out', async () => {
    separator = pad('0x01', { size: 32 });
    const o = await createCheckout(req);
    expect(o.contract).toBeUndefined();
    expect(o.calls).toHaveLength(3);
  });
  test('an unreadable USDG leaves the contract path out', async () => {
    contractDeps.read = (async () => {
      throw new Error('rpc down');
    }) as typeof contractDeps.read;
    expect((await createCheckout(req)).contract).toBeUndefined();
  });
  test('CHECKOUT_ADDRESS empty: no contract section, exactly the current flow', async () => {
    contractDeps.checkout = () => '';
    const o = await createCheckout(req);
    expect(o.contract).toBeUndefined();
    expect('contract' in o).toBe(false);
  });
});

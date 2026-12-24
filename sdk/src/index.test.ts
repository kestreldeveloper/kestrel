// biome-ignore-all lint/style/noNonNullAssertion: test indexes are fixed
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { decodeFunctionData, encodeFunctionData, erc20Abi, pad, parseAbi } from 'viem';
import {
  checkoutPayAbi,
  DecodeRefused,
  fillPermitSignature,
  Kestrel,
  KestrelApiError,
  type Order,
  PERMIT_TYPES,
  type Product,
  ROBINHOOD,
  verifyContractOrder,
  verifyOrder,
} from './index';

const BUYER = '0x1111111111111111111111111111111111111111';
const SAFE = '0x3333333333333333333333333333333333333333';
const depositoryAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);

const order = (fee = 750_000n): Order => ({
  orderId: 'ord_x',
  status: 'built',
  lockedUntil: new Date().toISOString(),
  fees: {
    cardMicros: '50000000',
    providerFeeMicros: '2250000',
    relayFeeMicros: '40000',
    kestrelFeeMicros: '750000',
    totalMicros: '53040000',
    maxTotalMicros: '55000000',
  },
  pay: { asset: 'USDG', amount: (52_290_000n + fee).toString(), decimals: 6 },
  relayRequestId: `0x${'ab'.repeat(32)}`,
  depositId: `0x${'ab'.repeat(32)}`,
  batchHash: '0x',
  calls: [
    {
      to: ROBINHOOD.usdg,
      data: encodeFunctionData({
        abi: erc20Abi,
        functionName: 'approve',
        args: [ROBINHOOD.relayDepository, 52_290_000n],
      }),
      value: '0',
    },
    {
      to: ROBINHOOD.relayDepository,
      data: encodeFunctionData({
        abi: depositoryAbi,
        functionName: 'depositErc20',
        args: [BUYER, ROBINHOOD.usdg, 52_290_000n, `0x${'ab'.repeat(32)}`],
      }),
      value: '0',
    },
    {
      to: ROBINHOOD.usdg,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [SAFE, fee] }),
      value: '0',
    },
  ],
});

describe('sdk', () => {
  test('the decode check is the same code the server runs', () => {
    const here = readFileSync(new URL('./decode.ts', import.meta.url), 'utf8');
    const server = readFileSync(new URL('../../app/src/shared/decode.ts', import.meta.url), 'utf8');
    expect(here).toBe(server);
  });
  test('verifyOrder accepts a real batch and refuses a fee sent elsewhere', () => {
    expect(verifyOrder(order(), BUYER, SAFE).totalOut).toBe(53_040_000n);
    const bad = order();
    bad.calls[2]!.data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [BUYER, 1n] });
    expect(() => verifyOrder(bad, BUYER, SAFE)).toThrow(DecodeRefused);
  });
  test('client sends JSON, the bearer key, and turns API errors into KestrelApiError', async () => {
    const seen: Request[] = [];
    const k = new Kestrel({
      baseUrl: 'https://api.example.test/',
      apiKey: 'kst_test',
      fetch: (async (url: string, init: RequestInit) => {
        seen.push(new Request(url, init));
        if (String(url).endsWith('/v1/checkout/nope'))
          return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Order not found.' } }), {
            status: 404,
          });
        return new Response(JSON.stringify(order()), { status: 201 });
      }) as typeof fetch,
    });
    const o = await k.quote({
      buyer: BUYER,
      productId: 'visa-us-virtual',
      amountUsd: '50',
      recipientEmail: 'a@b.co',
    });
    expect(o.orderId).toBe('ord_x');
    expect(seen[0]!.url).toBe('https://api.example.test/v1/checkout/quote');
    expect(seen[0]!.headers.get('authorization')).toBe('Bearer kst_test');
    const err = await k.order('nope').catch((e) => e);
    expect(err).toBeInstanceOf(KestrelApiError);
    expect((err as KestrelApiError).code).toBe('NOT_FOUND');
  });
});

describe('sdk: KestrelCheckout path', () => {
  const CHECKOUT = '0x00000000000000000000000000000000c0ffee01' as const;
  const DEPOSIT = 52_290_000n;
  const FEE = 750_000n;
  const wireOrder = {
    orderId: pad('0x0123', { size: 32 }),
    relayRequestId: `0x${'ab'.repeat(32)}`,
    payer: BUYER,
    depository: ROBINHOOD.relayDepository,
    depositAmount: DEPOSIT.toString(),
    feeAmount: FEE.toString(),
    feeSafe: SAFE,
    deadline: '1800000000',
  };
  const template = encodeFunctionData({
    abi: checkoutPayAbi,
    functionName: 'payWithPermit',
    args: [
      {
        orderId: wireOrder.orderId,
        relayRequestId: wireOrder.relayRequestId as `0x${string}`,
        payer: BUYER,
        depository: ROBINHOOD.relayDepository,
        depositAmount: DEPOSIT,
        feeAmount: FEE,
        feeSafe: SAFE,
        deadline: 1_800_000_000n,
      },
      1_800_000_000n,
      0,
      pad('0x00', { size: 32 }),
      pad('0x00', { size: 32 }),
    ],
  });
  const withContract = (): Order => ({
    ...order(),
    contract: {
      address: CHECKOUT,
      order: wireOrder,
      orderHash: pad('0x01', { size: 32 }),
      permitTypedData: {
        domain: { name: 'Global Dollar', version: '1', chainId: 4663, verifyingContract: ROBINHOOD.usdg },
        types: { Permit: PERMIT_TYPES.Permit.map((f) => ({ ...f })) },
        primaryType: 'Permit',
        message: {
          owner: BUYER,
          spender: CHECKOUT,
          value: (DEPOSIT + FEE).toString(),
          nonce: '0',
          deadline: '1800000000',
        },
      },
      call: { to: CHECKOUT, data: template, value: '0' },
    },
  });
  test('the template and the signed call both verify; the signature lands in v, r, s', async () => {
    const o = withContract();
    expect(verifyContractOrder(o, BUYER, SAFE, CHECKOUT).totalOut).toBe(DEPOSIT + FEE);
    const sig = `0x${'11'.repeat(32)}${'22'.repeat(32)}1c` as `0x${string}`;
    const filled = fillPermitSignature(o.contract!.call, sig);
    const args = decodeFunctionData({ abi: checkoutPayAbi, data: filled.data }).args;
    expect(args[2]).toBe(28);
    expect(args[3]).toBe(`0x${'11'.repeat(32)}`);
    expect(verifyContractOrder(o, BUYER, SAFE, CHECKOUT, filled).totalOut).toBe(DEPOSIT + FEE);
  });
  test('refuses another buyer, another checkout, a permit for more, and an order without the section', () => {
    expect(() => verifyContractOrder(withContract(), SAFE, SAFE, CHECKOUT)).toThrow(DecodeRefused);
    expect(() => verifyContractOrder(withContract(), BUYER, SAFE, SAFE)).toThrow(DecodeRefused);
    const more = withContract();
    more.contract!.permitTypedData.message.value = (DEPOSIT + FEE + 1n).toString();
    expect(() => verifyContractOrder(more, BUYER, SAFE, CHECKOUT)).toThrow('deposit plus fee');
    expect(() => verifyContractOrder(order(), BUYER, SAFE, CHECKOUT)).toThrow('no contract payment');
  });
});

test('the rules of a product are typed, and an answer without them still fits', () => {
  const old: Product = {
    id: 'p',
    network: 'visa',
    region: 'GLOBAL',
    minUsdMicros: '5000000',
    maxUsdMicros: '1000000000',
    feeBps: 250,
    feeFlatMicros: '10100000',
    applePay: false,
    expiryMonths: 24,
  };
  const now: Product = { ...old, rules: 'Online use only.' };
  expect([old.rules, now.rules]).toEqual([undefined, 'Online use only.']);
});

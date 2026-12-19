// biome-ignore-all lint/style/noNonNullAssertion: test indexes are fixed
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { encodeFunctionData, erc20Abi, parseAbi } from 'viem';
import { DecodeRefused, Kestrel, KestrelApiError, type Order, ROBINHOOD, verifyOrder } from './index';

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

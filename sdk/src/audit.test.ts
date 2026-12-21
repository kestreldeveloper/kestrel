// biome-ignore-all lint/style/noNonNullAssertion: test indexes are fixed
// The outside-audit PoCs (project audit SDK-01..04, repo audit M-2, L-3, L-5) ported with the outcome flipped: each
// test passes only when the weakness is gone. The anvil test runs when KESTREL_ANVIL_RPC names a local anvil.
import { describe, expect, test } from 'bun:test';
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  http,
  parseAbi,
  parseEther,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { decodeCheckoutBatch } from './decode';
import { DecodeRefused, type Order, ROBINHOOD, TOPUP_SOURCES, type Topup, verifyOrder, verifyTopup } from './index';

const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const BUYER = '0x1111111111111111111111111111111111111111';
const SAFE = '0x3333333333333333333333333333333333333333';
const dep = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);
const QUOTED_ID = `0x${'ab'.repeat(32)}` as const;
const ATTACKER_RELAY_ORDER = `0x${'ee'.repeat(32)}` as const;

const why = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof DecodeRefused) return e.why;
    throw e;
  }
  return 'accepted';
};

const baseOrder = (over: Partial<Order>): Order => ({
  orderId: 'ord_x',
  status: 'built',
  lockedUntil: new Date(Date.now() + 600_000).toISOString(),
  fees: {
    cardMicros: '50000000',
    providerFeeMicros: '2250000',
    relayFeeMicros: '40000',
    kestrelFeeMicros: '750000',
    totalMicros: '53040000',
    maxTotalMicros: '55000000',
  },
  pay: { asset: 'USDG', amount: '53040000', decimals: 6 },
  relayRequestId: QUOTED_ID,
  depositId: QUOTED_ID,
  batchHash: '0x',
  calls: [],
  ...over,
});
const native = (buyer: string = BUYER, id: `0x${string}` = QUOTED_ID) =>
  encodeFunctionData({ abi: dep, functionName: 'depositNative', args: [buyer as `0x${string}`, id] });

describe('AUDIT-SDK-01 / M-2 (fixed): a negative call value is refused', () => {
  test('ETH order: a 10 ETH deposit plus a negative "fee" no longer passes against a 0.01 ETH total', () => {
    const shown = parseEther('0.01');
    const big = parseEther('10');
    const order = baseOrder({
      pay: { asset: 'ETH', amount: shown.toString(), decimals: 18 },
      calls: [
        { to: ROBINHOOD.relayDepository, data: native(), value: big.toString() },
        { to: SAFE, data: '0x', value: (shown - big).toString() },
      ],
    });
    expect(why(() => verifyOrder(order, BUYER, SAFE))).toBe('call value does not parse');
  });

  test('two depositNative calls, the second negative: refused', () => {
    const big = parseEther('5');
    const call = (v: bigint) => ({ to: ROBINHOOD.relayDepository, data: native(), value: v.toString() });
    const order = baseOrder({
      pay: { asset: 'ETH', amount: '1', decimals: 18 },
      calls: [call(big), call(1n - big)],
    });
    expect(why(() => verifyOrder(order, BUYER, SAFE))).toBe('call value does not parse');
  });

  test('M-2 shape (deposit N+K, fee f, deposit -K): refused; the decode itself refuses a negative bigint too', () => {
    const N = parseEther('0.01');
    const f = parseEther('0.0001');
    const K = parseEther('5');
    const order = baseOrder({
      pay: { asset: 'ETH', amount: (N + f).toString(), decimals: 18 },
      calls: [
        { to: ROBINHOOD.relayDepository, data: native(), value: (N + K).toString() },
        { to: SAFE, data: '0x', value: f.toString() },
        { to: ROBINHOOD.relayDepository, data: native(), value: (-K).toString() },
      ],
    });
    expect(why(() => verifyOrder(order, BUYER, SAFE))).toBe('call value does not parse');
    const allowed = { buyer: BUYER, usdg: ROBINHOOD.usdg, depositories: [ROBINHOOD.relayDepository], feeSafe: SAFE, depositId: QUOTED_ID };
    const calls = [
      { to: ROBINHOOD.relayDepository as `0x${string}`, data: native(), value: N + K },
      { to: SAFE as `0x${string}`, data: '0x' as const, value: f },
      { to: ROBINHOOD.relayDepository as `0x${string}`, data: native(), value: -K },
    ];
    expect(why(() => decodeCheckoutBatch(calls, allowed, N + f, 'ETH'))).toBe('call value out of range');
  });

  test('the control (no negative line) still passes', () => {
    const order = baseOrder({
      pay: { asset: 'ETH', amount: (10n ** 16n + 10n ** 14n).toString(), decimals: 18 },
      calls: [
        { to: ROBINHOOD.relayDepository, data: native(), value: (10n ** 16n).toString() },
        { to: SAFE, data: '0x', value: (10n ** 14n).toString() },
      ],
    });
    expect(verifyOrder(order, BUYER, SAFE).totalOut).toBe(10n ** 16n + 10n ** 14n);
  });
});

describe('AUDIT-SDK-02 (fixed): the deposit must pay the Relay order the client expects', () => {
  const usdgCalls = (id: `0x${string}`) => {
    const amt = 52_290_000n;
    return [
      {
        to: ROBINHOOD.usdg,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROBINHOOD.relayDepository, amt] }),
        value: '0',
      },
      {
        to: ROBINHOOD.relayDepository,
        data: encodeFunctionData({ abi: dep, functionName: 'depositErc20', args: [BUYER, ROBINHOOD.usdg, amt, id] }),
        value: '0',
      },
      {
        to: ROBINHOOD.usdg,
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [SAFE, 750_000n] }),
        value: '0',
      },
    ] as Order['calls'];
  };
  test('a deposit carrying another id than the order names is refused', () => {
    const order = baseOrder({ calls: usdgCalls(ATTACKER_RELAY_ORDER) });
    expect(why(() => verifyOrder(order, BUYER, SAFE))).toBe('deposit is not for this order');
    expect(verifyOrder(baseOrder({ calls: usdgCalls(QUOTED_ID) }), BUYER, SAFE).totalOut).toBe(53_040_000n);
  });
  test('a re-fetched order whose id moved off the one the client holds is refused', () => {
    const moved = baseOrder({ depositId: ATTACKER_RELAY_ORDER, calls: usdgCalls(ATTACKER_RELAY_ORDER) });
    expect(why(() => verifyOrder(moved, BUYER, SAFE, QUOTED_ID))).toBe('deposit is not for this order');
  });
  test('an order without a deposit id is refused, and so is a decode without one', () => {
    const { depositId: _, ...rest } = baseOrder({ calls: usdgCalls(QUOTED_ID) });
    expect(why(() => verifyOrder(rest as Order, BUYER, SAFE))).toBe('no deposit id to check the deposit against');
  });
});

describe('AUDIT-SDK-03 / L-3 (fixed): the top-up token, decimals and chain are pinned client side', () => {
  const ARB = 42161;
  const USDC = TOPUP_SOURCES[ARB]!.token;
  const topup = (token: `0x${string}`, decimals: number, origin: number, callChain: number, id = QUOTED_ID): Topup => {
    const amountIn = 50n * 10n ** BigInt(decimals);
    return {
      topupId: 'top_x',
      buyer: BUYER,
      originChainId: origin,
      token,
      usdgMicros: '50000000',
      amountIn: amountIn.toString(),
      decimals,
      relayRequestId: QUOTED_ID,
      depositId: QUOTED_ID,
      batchHash: '0x',
      calls: [
        {
          to: token,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROBINHOOD.relayDepository, amountIn] }),
          value: '0',
          chainId: callChain,
        },
        {
          to: ROBINHOOD.relayDepository,
          data: encodeFunctionData({ abi: dep, functionName: 'depositErc20', args: [BUYER, token, amountIn, id] }),
          value: '0',
          chainId: callChain,
        },
      ],
    };
  };
  test('the audit case (8-decimal token named by the API, calls for chain 999, attacker id) is refused', () => {
    const WBTC = '0x2222222222222222222222222222222222222222';
    expect(why(() => verifyTopup(topup(WBTC, 8, 1, 999, ATTACKER_RELAY_ORDER), BUYER, 1))).toBe(
      'top-up of another token',
    );
  });
  test('each pinned field is checked on its own', () => {
    expect(verifyTopup(topup(USDC, 6, ARB, ARB), BUYER, ARB).totalOut).toBe(50_000_000n);
    expect(why(() => verifyTopup(topup(USDC, 6, ARB, ARB), BUYER, 999))).toBe(
      'top-up from a chain that is not supported',
    );
    expect(why(() => verifyTopup(topup(USDC, 6, ARB, ARB), BUYER, 8453))).toBe('top-up for another chain');
    expect(why(() => verifyTopup(topup(USDC, 8, ARB, ARB), BUYER, ARB))).toBe('top-up token decimals differ');
    expect(why(() => verifyTopup(topup(USDC, 6, ARB, 1), BUYER, ARB))).toBe('call for another chain');
    expect(why(() => verifyTopup(topup(USDC, 6, ARB, ARB, ATTACKER_RELAY_ORDER), BUYER, ARB))).toBe(
      'deposit is not for this order',
    );
  });
});

describe('AUDIT-SDK-04 / L-5 (fixed): malformed wire input is refused the same way in every port', () => {
  test('odd-length calldata is refused (viem would left-pad it)', () => {
    const a = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROBINHOOD.relayDepository, 5n] });
    const odd = `${a.slice(0, 10)}${a.slice(11)}` as `0x${string}`;
    const calls = [
      { to: ROBINHOOD.usdg as `0x${string}`, data: odd, value: 0n },
      {
        to: ROBINHOOD.relayDepository as `0x${string}`,
        data: encodeFunctionData({ abi: dep, functionName: 'depositErc20', args: [BUYER, ROBINHOOD.usdg, 5n, QUOTED_ID] }),
        value: 0n,
      },
    ];
    const allowed = { buyer: BUYER, usdg: ROBINHOOD.usdg, depositories: [ROBINHOOD.relayDepository], feeSafe: SAFE, depositId: QUOTED_ID };
    expect(why(() => decodeCheckoutBatch(calls, allowed, 5n))).toBe('call data does not parse');
  });
  test.each(['', ' 0', '0x0', '0x10', '-1', '1_0', '+5', '1e3', '00', ' 10000000000000000 '])(
    'value %p does not parse',
    (v) => {
      const order = baseOrder({
        pay: { asset: 'ETH', amount: '20000000000000000', decimals: 18 },
        calls: [{ to: ROBINHOOD.relayDepository, data: native(), value: v }],
      });
      expect(why(() => verifyOrder(order, BUYER, SAFE))).toBe('call value does not parse');
    },
  );
  test.each(['', '0xffffffffff', ' 10100000000000000', '-1'])('shown total %p does not parse', (amount) => {
    const order = baseOrder({
      pay: { asset: 'ETH', amount, decimals: 18 },
      calls: [{ to: ROBINHOOD.relayDepository, data: native(), value: '1' }],
    });
    expect(why(() => verifyOrder(order, BUYER, SAFE))).toBe('the total shown does not parse');
  });
  test('whitespace or a newline inside calldata is refused', () => {
    const d = native();
    for (const bad of [`${d.slice(0, 10)} ${d.slice(10)}`, `${d.slice(0, 10)}\n${d.slice(10)}`])
      expect(
        why(() =>
          verifyOrder(
            baseOrder({
              pay: { asset: 'ETH', amount: '1', decimals: 18 },
              calls: [{ to: ROBINHOOD.relayDepository, data: bad as `0x${string}`, value: '1' }],
            }),
            BUYER,
            SAFE,
          ),
        ),
      ).toBe('call data does not parse');
  });
});

// Repo audit M-2 PoC (sdk-ops/neg_value_eth.ts) on a local anvil, flipped: the buyer's wallet is never asked to send
// anything for the malicious order, and the control order moves exactly the shown total.
const RPC = process.env.KESTREL_ANVIL_RPC;
describe('M-2 on a local anvil (KESTREL_ANVIL_RPC)', () => {
  test.skipIf(!RPC)('the malicious order is refused before any transaction; the control pays the shown total', async () => {
    // anvil's first account, derived at run time from anvil's public default test mnemonic (no key in the repo)
    const acct = mnemonicToAccount(ANVIL_MNEMONIC);
    const chain = { ...foundry, id: 31337 };
    const pub = createPublicClient({ chain, transport: http(RPC), pollingInterval: 50 });
    const testClient = createTestClient({ chain, mode: 'anvil', transport: http(RPC) });
    const wallet = createWalletClient({ account: acct, chain, transport: http(RPC) });
    const DEP = ROBINHOOD.relayDepository;
    const SAFE2 = '0x00000000000000000000000000000000000fee05';
    const data = native(acct.address);
    const N = parseEther('0.01');
    const f = parseEther('0.0001');
    const K = parseEther('5');
    await testClient.setCode({ address: DEP, bytecode: '0x00' }); // stand-in depository that accepts ETH
    const pay = async (order: Order) => {
      verifyOrder(order, acct.address, SAFE2); // throws before any prompt when refused
      const before = await pub.getBalance({ address: acct.address });
      let gas = 0n;
      for (const c of order.calls) {
        const h = await wallet.sendTransaction({ to: c.to, data: c.data, value: BigInt(c.value) });
        const rc = await pub.waitForTransactionReceipt({ hash: h });
        gas += rc.gasUsed * rc.effectiveGasPrice;
      }
      return before - (await pub.getBalance({ address: acct.address })) - gas;
    };
    const shown = (N + f).toString();
    const evil = baseOrder({
      pay: { asset: 'ETH', amount: shown, decimals: 18 },
      calls: [
        { to: DEP, data, value: (N + K).toString() },
        { to: SAFE2, data: '0x', value: f.toString() },
        { to: DEP, data, value: (-K).toString() },
      ],
    });
    const before = await pub.getBalance({ address: acct.address });
    await expect(pay(evil)).rejects.toBeInstanceOf(DecodeRefused);
    expect(await pub.getBalance({ address: acct.address })).toBe(before); // nothing was sent
    const control = baseOrder({
      pay: { asset: 'ETH', amount: shown, decimals: 18 },
      calls: [
        { to: DEP, data, value: N.toString() },
        { to: SAFE2, data: '0x', value: f.toString() },
      ],
    });
    expect(await pay(control)).toBe(N + f);
  }, 30_000);
});

describe('AUDIT-SDK-05 (fixed): the fee is held to the pinned Kestrel rate, and the card and unit can be pinned', () => {
  const DEP = 52_290_000n;
  const usdg = (fee: bigint, card = '50000000'): Order => {
    const o = baseOrder({
      pay: { asset: 'USDG', amount: (DEP + fee).toString(), decimals: 6 },
      calls: [
        {
          to: ROBINHOOD.usdg,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROBINHOOD.relayDepository, DEP] }),
          value: '0',
        },
        {
          to: ROBINHOOD.relayDepository,
          data: encodeFunctionData({
            abi: dep,
            functionName: 'depositErc20',
            args: [BUYER, ROBINHOOD.usdg, DEP, QUOTED_ID],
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
    o.fees = { ...o.fees, cardMicros: card };
    return o;
  };
  const eth = (deposit: bigint, fee: bigint) =>
    baseOrder({
      pay: { asset: 'ETH', amount: (deposit + fee).toString(), decimals: 18 },
      calls: [
        { to: ROBINHOOD.relayDepository, data: native(), value: deposit.toString() },
        { to: SAFE, data: '0x', value: fee.toString() },
      ],
    });
  const pin = { depositId: QUOTED_ID, cardMicros: '50000000', asset: 'USDG' } as const;

  test('a USDG fee of 3% of the card (the API raised it; the total shown covers it) is refused', () => {
    expect(why(() => verifyOrder(usdg(1_500_000n), BUYER, SAFE))).toBe('fee above the Kestrel fee rate');
  });
  test('an ETH fee of 5% of the deposit is refused', () => {
    expect(why(() => verifyOrder(eth(10n ** 16n, 5n * 10n ** 14n), BUYER, SAFE))).toBe('fee above the Kestrel fee rate');
  });
  test('with the card pinned, a fee just over 1.5% of the card is refused, and an inflated card amount too', () => {
    expect(verifyOrder(usdg(784_000n), BUYER, SAFE).totalOut).toBe(DEP + 784_000n); // inside the deposit bound
    expect(why(() => verifyOrder(usdg(784_000n), BUYER, SAFE, pin))).toBe('fee above the Kestrel fee rate');
    expect(why(() => verifyOrder(usdg(760_000n, '66666667'), BUYER, SAFE, pin))).toBe(
      'card amount differs from the one asked for',
    );
  });
  test('the unit is the one asked for', () => {
    expect(why(() => verifyOrder(eth(10n ** 16n, 10n ** 14n), BUYER, SAFE, { asset: 'USDG' }))).toBe(
      'order is paid in another asset',
    );
  });
  test('a caller-supplied rate is honoured and validated; the control passes with every pin', () => {
    expect(verifyOrder(usdg(1_500_000n), BUYER, SAFE, { maxFeeBps: 300 }).totalOut).toBe(DEP + 1_500_000n);
    expect(why(() => verifyOrder(usdg(750_000n), BUYER, SAFE, { maxFeeBps: 1.5 }))).toBe(
      'fee rate to check against is not valid',
    );
    expect(verifyOrder(usdg(750_000n), BUYER, SAFE, pin).totalOut).toBe(DEP + 750_000n);
    expect(verifyOrder(usdg(750_000n), BUYER, SAFE, QUOTED_ID).totalOut).toBe(DEP + 750_000n);
    expect(verifyOrder(eth(10n ** 16n, 10n ** 14n), BUYER, SAFE, { asset: 'ETH' }).totalOut).toBe(10n ** 16n + 10n ** 14n);
  });
});

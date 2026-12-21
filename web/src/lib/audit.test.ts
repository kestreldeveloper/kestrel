// The outside-audit PoCs (project audit SDK-01..04, repo audit M-2, L-3, L-5) ported to the site's own pay path with
// the outcome flipped: each test passes only when the weakness is gone in what this site runs before a wallet prompt.
import { encodeFunctionData, erc20Abi, type Hex, parseAbi, parseEther } from 'viem';
import { describe, expect, test } from 'vitest';
import type { ApiCall as Api } from './api';
import {
  type Allowed,
  type Call,
  DecodeRefused,
  decodeCheckoutBatch,
  decodeTopupBatch,
  TOPUP_SOURCES,
  topupSource,
} from './decode';
import { toCalls } from './pay';

type ApiCall = Api & { chainId?: number };

const buyer = '0x1111111111111111111111111111111111111111';
const usdg: Hex = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const depository: Hex = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const feeSafe: Hex = '0x2222222222222222222222222222222222222222';
const QUOTED_ID = `0x${'ab'.repeat(32)}` as Hex;
const OTHER_ID = `0x${'ee'.repeat(32)}` as Hex;
const dep = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);
const allowed: Allowed = { buyer, usdg, depositories: [depository], feeSafe, depositId: QUOTED_ID };
const native = (id: Hex = QUOTED_ID) =>
  encodeFunctionData({ abi: dep, functionName: 'depositNative', args: [buyer, id] });
const erc20 = (token: string, amount: bigint, id: Hex = QUOTED_ID) =>
  encodeFunctionData({ abi: dep, functionName: 'depositErc20', args: [buyer, token as Hex, amount, id] });
const approve = (amount: bigint) =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [depository, amount] });

const why = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof DecodeRefused) return e.why;
    throw e;
  }
  return 'accepted';
};

describe('SDK-01 / M-2 (fixed): a negative value never reaches the decode', () => {
  test('a 10 ETH deposit plus a negative "fee" is refused against a 0.01 ETH total', () => {
    const wire: ApiCall[] = [
      { to: depository, data: native(), value: parseEther('10').toString() },
      { to: feeSafe, data: '0x', value: (parseEther('0.01') - parseEther('10')).toString() },
    ];
    expect(why(() => decodeCheckoutBatch(toCalls(wire), allowed, parseEther('0.01'), 'ETH'))).toBe(
      'call value does not parse',
    );
  });
  test('the M-2 shape (deposit N+K, fee f, deposit -K) is refused; a negative bigint is refused by the decode too', () => {
    const n = parseEther('0.01');
    const f = parseEther('0.0001');
    const k = parseEther('5');
    const wire: ApiCall[] = [
      { to: depository, data: native(), value: (n + k).toString() },
      { to: feeSafe, data: '0x', value: f.toString() },
      { to: depository, data: native(), value: (-k).toString() },
    ];
    expect(why(() => toCalls(wire))).toBe('call value does not parse');
    const calls: Call[] = [
      { to: depository, data: native(), value: n + k },
      { to: feeSafe, data: '0x' as Hex, value: f },
      { to: depository, data: native(), value: -k },
    ];
    expect(why(() => decodeCheckoutBatch(calls, allowed, n + f, 'ETH'))).toBe('call value out of range');
  });
  test('the control still passes for exactly the shown total', () => {
    const wire: ApiCall[] = [
      { to: depository, data: native(), value: '10000000000000000' },
      { to: feeSafe, data: '0x', value: '100000000000000' },
    ];
    expect(decodeCheckoutBatch(toCalls(wire), allowed, 10_100_000_000_000_000n, 'ETH').totalOut).toBe(
      10_100_000_000_000_000n,
    );
  });
});

describe('SDK-02 (fixed): the deposit must pay the Relay order in the quote', () => {
  const calls = (id: Hex): ApiCall[] => [
    { to: usdg, data: approve(52_290_000n), value: '0' },
    { to: depository, data: erc20(usdg, 52_290_000n, id), value: '0' },
  ];
  test('a deposit carrying another order id is refused', () => {
    expect(why(() => decodeCheckoutBatch(toCalls(calls(OTHER_ID)), allowed, 53_040_000n))).toBe(
      'deposit is not for this order',
    );
    expect(decodeCheckoutBatch(toCalls(calls(QUOTED_ID)), allowed, 53_040_000n).totalOut).toBe(52_290_000n);
  });
  test('a quote with no deposit id is refused', () => {
    const { depositId: _, ...noId } = allowed;
    expect(why(() => decodeCheckoutBatch(toCalls(calls(QUOTED_ID)), noId, 53_040_000n))).toBe(
      'no deposit id to check the deposit against',
    );
  });
});

describe('SDK-03 / L-3 (fixed): the top-up token and chain come from this site, not the quote', () => {
  const arb = 42161;
  const usdc = TOPUP_SOURCES[arb]?.token ?? '';
  const top = { buyer, depositories: [depository], depositId: QUOTED_ID };
  test('the audit case (any token the API names, calls for chain 999) is refused', () => {
    const wbtc = '0x2222222222222222222222222222222222222222';
    const wire: ApiCall[] = [
      { to: wbtc, data: approve(5_000_000_000n), value: '0', chainId: 999 },
      { to: depository, data: erc20(wbtc, 5_000_000_000n, OTHER_ID), value: '0', chainId: 999 },
    ];
    expect(why(() => decodeTopupBatch(toCalls(wire), top, 5_000_000_000n, arb))).toBe(
      'call for another chain',
    );
    const sameChain = wire.map((c) => ({ ...c, chainId: arb }));
    expect(why(() => decodeTopupBatch(toCalls(sameChain), top, 5_000_000_000n, arb))).toBe(
      'call to an unknown contract',
    );
  });
  test('the pinned table is the server table; unknown chains and prototype keys are refused', () => {
    expect(topupSource(arb)?.decimals).toBe(6);
    expect(topupSource(56)?.decimals).toBe(18);
    expect(topupSource(999)).toBeUndefined();
    expect(topupSource(Number.NaN)).toBeUndefined();
    expect(Object.isFrozen(TOPUP_SOURCES)).toBe(true);
    const good: ApiCall[] = [
      { to: usdc, data: approve(50_000_000n), value: '0', chainId: arb },
      { to: depository, data: erc20(usdc, 50_000_000n), value: '0', chainId: arb },
    ];
    expect(decodeTopupBatch(toCalls(good), top, 50_000_000n, arb).totalOut).toBe(50_000_000n);
    expect(why(() => decodeTopupBatch(toCalls(good), top, 50_000_000n, 8453))).toBe('call for another chain');
  });
});

describe('SDK-04 / L-5 (fixed): malformed wire input is refused, as in the SDKs and the Python port', () => {
  test.each(['', ' 0', '0x10', '-1', '1_0', '+5', '1e3', '00', '1.0'])(
    'call value %j is refused',
    (value) => {
      expect(why(() => toCalls([{ to: depository, data: native(), value }]))).toBe(
        'call value does not parse',
      );
    },
  );
  test('odd-length or spaced calldata is refused', () => {
    const d = approve(5n);
    expect(
      why(() => toCalls([{ to: usdg, data: `${d.slice(0, 10)}${d.slice(11)}` as Hex, value: '0' }])),
    ).toBe('call data does not parse');
    expect(
      why(() => toCalls([{ to: usdg, data: `${d.slice(0, 10)} ${d.slice(10)}` as Hex, value: '0' }])),
    ).toBe('call data does not parse');
  });
});

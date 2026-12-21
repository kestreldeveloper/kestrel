import { describe, expect, test } from 'bun:test';
import { encodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';
import { type Allowed, type Call, DecodeRefused, decodeCheckoutBatch } from './decode';

const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const DEP = '0x4cd00e387622c35bddb9b4c962c136462338bc31' as const;
const SAFE = '0x00000000000000000000000000000000000fee05' as const;
const BUYER = '0x1111111111111111111111111111111111111111' as const;
const ID = `0x${'ab'.repeat(32)}` as Hex;
const abi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);
const allowed: Allowed = { buyer: BUYER, usdg: USDG, depositories: [DEP], feeSafe: SAFE };

function refusal(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    if (e instanceof DecodeRefused) return e.why;
    throw e;
  }
  return 'accepted';
}

describe('decodeCheckoutBatch', () => {
  const approve: Call = {
    to: USDG,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEP, 10n] }),
    value: 0n,
  };
  test('a depositNative call in a USDG batch is refused as "not a USDG deposit"', () => {
    const native: Call = {
      to: DEP,
      data: encodeFunctionData({ abi, functionName: 'depositNative', args: [BUYER, ID] }),
      value: 0n,
    };
    expect(refusal(() => decodeCheckoutBatch([approve, native], allowed, 100n))).toBe('not a USDG deposit');
  });
  test('data that is no depository call is still "unknown depository call"', () => {
    const junk: Call = { to: DEP, data: '0xdeadbeef', value: 0n };
    expect(refusal(() => decodeCheckoutBatch([approve, junk], allowed, 100n))).toBe(
      'unknown depository call',
    );
  });
  test('a USDG deposit for the buyer passes', () => {
    const dep: Call = {
      to: DEP,
      data: encodeFunctionData({ abi, functionName: 'depositErc20', args: [BUYER, USDG, 10n, ID] }),
      value: 0n,
    };
    expect(decodeCheckoutBatch([approve, dep], allowed, 10n).totalOut).toBe(10n);
  });
});

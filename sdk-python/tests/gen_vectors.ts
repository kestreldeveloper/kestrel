// Writes tests/vectors.json: the TypeScript decode check (sdk/src/decode.ts, the same file the server runs) applied to
// a set of batches, so the Python port is tested against the real thing. Regenerate after any change to decode.ts:
//   cd backend/sdk-python && NODE_PATH=../sdk/node_modules bun tests/gen_vectors.ts > tests/vectors.json
import { encodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';
import { type Allowed, type Call, DecodeRefused, decodeCheckoutBatch } from '../../sdk/src/decode';

const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const DEP = '0x4cd00e387622c35bddb9b4c962c136462338bc31' as const;
const SAFE = '0x00000000000000000000000000000000000fee05' as const;
const CHECKOUT = '0x00000000000000000000000000000000c0ffee01' as const;
const BUYER = '0x1111111111111111111111111111111111111111' as const;
const OTHER = '0x2222222222222222222222222222222222222222' as const;
const ID = `0x${'ab'.repeat(32)}` as Hex;
const abi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);
const A = 52_330_000n;
const F = 750_000n;
const allowed: Allowed = { buyer: BUYER, usdg: USDG, depositories: [DEP], feeSafe: SAFE };

const approve = (spender: Hex, amount: bigint): Call => ({
  to: USDG,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
  value: 0n,
});
const transfer = (to: Hex, amount: bigint): Call => ({
  to: USDG,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }),
  value: 0n,
});
const depErc20 = (depositor: Hex, token: Hex, amount: bigint, to: Hex = DEP): Call => ({
  to,
  data: encodeFunctionData({ abi, functionName: 'depositErc20', args: [depositor, token, amount, ID] }),
  value: 0n,
});
const depNative = (depositor: Hex, value: bigint, to: Hex = DEP): Call => ({
  to,
  data: encodeFunctionData({ abi, functionName: 'depositNative', args: [depositor, ID] }),
  value,
});
const good = () => [approve(DEP, A), depErc20(BUYER, USDG, A), transfer(SAFE, F)];
const goodEth = () => [depNative(BUYER, 10n ** 16n), { to: SAFE, data: '0x' as Hex, value: 10n ** 14n }];
const withCall = (i: number, c: Call, base = good()) => {
  const x = [...base];
  x[i] = c;
  return x;
};
const dirty = (data: Hex, wordStart: number) =>
  `${data.slice(0, 10 + wordStart * 64)}ff${data.slice(12 + wordStart * 64)}` as Hex;

type Case = { name: string; unit: 'USDG' | 'ETH'; calls: Call[]; allowed: Allowed; shownTotal: bigint };
const cases: Case[] = [];
const add = (name: string, calls: Call[], o: { unit?: 'USDG' | 'ETH'; allowed?: Allowed; shown?: bigint } = {}) =>
  cases.push({ name, unit: o.unit ?? 'USDG', calls, allowed: o.allowed ?? allowed, shownTotal: o.shown ?? 10n ** 30n });

add('usdg good', good(), { shown: A + F });
add('usdg good, shown total one short', good(), { shown: A + F - 1n });
add('usdg approve to checkout', withCall(0, approve(CHECKOUT, A)), { allowed: { ...allowed, checkout: CHECKOUT } });
add('usdg approve to checkout not configured', withCall(0, approve(CHECKOUT, A)));
add('no calls', []);
add('five calls', [...good(), transfer(SAFE, 1n), transfer(SAFE, 1n)]);
add('usdg call with ETH', withCall(2, { ...transfer(SAFE, F), value: 1n }));
add('usdg unknown call', withCall(2, { to: USDG, data: '0xdeadbeef', value: 0n }));
add('usdg empty data', withCall(2, { to: USDG, data: '0x', value: 0n }));
add('usdg transferFrom', withCall(2, { to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transferFrom', args: [BUYER, SAFE, F] }), value: 0n }));
add('usdg decimals', withCall(2, { to: USDG, data: '0x313ce567', value: 0n }));
add('usdg approve unknown spender', withCall(0, approve(OTHER, A)));
add('usdg fee to someone else', withCall(2, transfer(OTHER, F)));
add('usdg depositNative in a USDG batch', withCall(1, depNative(BUYER, 0n)));
add('depository junk', withCall(1, { to: DEP, data: '0xdeadbeef', value: 0n }));
add('deposit for someone else', withCall(1, depErc20(OTHER, USDG, A)));
add('deposit of another token', withCall(1, depErc20(BUYER, OTHER, A)));
add('call to an unknown contract', withCall(1, depErc20(BUYER, USDG, A, OTHER)));
add('approve only', [approve(DEP, A)]);
add('approval above the deposit', withCall(0, approve(DEP, A + 1n)));
add('two approvals adding up above', [approve(DEP, A), approve(DEP, 1n), depErc20(BUYER, USDG, A), transfer(SAFE, F)]);
add('dirty upper bytes in depositor word', withCall(1, { ...depErc20(BUYER, USDG, A), data: dirty(depErc20(BUYER, USDG, A).data, 0) }));
add('trailing bytes after transfer', withCall(2, { ...transfer(SAFE, F), data: `${transfer(SAFE, F).data}00ff` as Hex }));
add('truncated approve', withCall(0, { ...approve(DEP, A), data: approve(DEP, A).data.slice(0, 74) as Hex }));
add('approve data one byte short', withCall(0, { ...approve(DEP, A), data: approve(DEP, A).data.slice(0, -2) as Hex }));
add('uppercase selector', withCall(2, { ...transfer(SAFE, F), data: `0x${transfer(SAFE, F).data.slice(2).toUpperCase()}` as Hex }));
add('uppercase addresses in to', good().map((c) => ({ ...c, to: `0x${c.to.slice(2).toUpperCase()}` as Hex })));
add('eth good', goodEth(), { unit: 'ETH', shown: 10n ** 16n + 10n ** 14n });
add('eth shown total one short', goodEth(), { unit: 'ETH', shown: 10n ** 16n + 10n ** 14n - 1n });
add('eth fee Safe with data', withCall(1, { to: SAFE, data: '0x00', value: 1n }, goodEth()), { unit: 'ETH' });
add('eth fee Safe without value', withCall(1, { to: SAFE, data: '0x', value: 0n }, goodEth()), { unit: 'ETH' });
add('eth unknown contract', withCall(1, { to: OTHER, data: '0x', value: 1n }, goodEth()), { unit: 'ETH' });
add('eth depositErc20', withCall(0, depErc20(BUYER, USDG, A), goodEth()), { unit: 'ETH' });
add('eth depository junk', withCall(0, { to: DEP, data: '0x12', value: 1n }, goodEth()), { unit: 'ETH' });
add('eth deposit for someone else', withCall(0, depNative(OTHER, 1n), goodEth()), { unit: 'ETH' });
add('eth deposit without ETH', withCall(0, depNative(BUYER, 0n), goodEth()), { unit: 'ETH' });
add('eth fee only', [{ to: SAFE, data: '0x', value: 1n }], { unit: 'ETH' });
add('eth token call refused as unknown contract', withCall(1, transfer(SAFE, 1n), goodEth()), { unit: 'ETH' });

// Calldata as [selector, word, word, ...] with the words unprefixed: easier to read than one long string, and no
// 32-byte 0x value for the repository's key scanner to stop on. tests/test_decode.py joins it back.
const splitData = (data: Hex): string[] => {
  const rest = data.slice(10);
  const words: string[] = [data.slice(0, 10)];
  for (let i = 0; i < rest.length; i += 64) words.push(rest.slice(i, i + 64));
  return words;
};

const out = cases.map((c) => {
  let expect: unknown;
  try {
    const r = decodeCheckoutBatch(c.calls, c.allowed, c.shownTotal, c.unit);
    expect = { ok: { lines: r.lines.map((l) => ({ kind: l.kind, amount: l.amount.toString() })), totalOut: r.totalOut.toString() } };
  } catch (e) {
    if (!(e instanceof DecodeRefused)) throw e;
    expect = { refused: e.why };
  }
  return {
    name: c.name,
    unit: c.unit,
    calls: c.calls.map((x) => ({ to: x.to, data: splitData(x.data), value: x.value.toString() })),
    allowed: c.allowed,
    shownTotal: c.shownTotal.toString(),
    expect,
  };
});
console.log(JSON.stringify(out, null, 1));

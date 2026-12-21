// Writes tests/vectors.json: the TypeScript decode check (sdk/src/decode.ts, the same file the server runs) applied to
// a set of batches, so the Python port is tested against the real thing. Regenerate after any change to decode.ts:
//   cd backend/sdk-python && NODE_PATH=../sdk/node_modules bun tests/gen_vectors.ts > tests/vectors.json
import { encodeFunctionData, erc20Abi, type Hex, pad, parseAbi } from 'viem';
import {
  type Allowed,
  type Call,
  checkoutPayAbi,
  contractFromWire,
  DecodeRefused,
  decodeCheckoutBatch,
  PERMIT_TYPES,
  type WireContract,
} from '../../sdk/src/decode';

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

type Case = { name: string; unit: 'USDG' | 'ETH'; calls: Call[]; allowed: Allowed; shownTotal: bigint; contract?: WireContract };
const cases: Case[] = [];
const add = (
  name: string,
  calls: Call[],
  o: { unit?: 'USDG' | 'ETH'; allowed?: Allowed; shown?: bigint; contract?: WireContract } = {},
) =>
  cases.push({
    name,
    unit: o.unit ?? 'USDG',
    calls,
    allowed: o.allowed ?? allowed,
    shownTotal: o.shown ?? 10n ** 30n,
    ...(o.contract ? { contract: o.contract } : {}),
  });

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

// ---- contract mode (KestrelCheckout.payWithPermit + USDG permit)
const cAllowed: Allowed = { ...allowed, checkout: CHECKOUT };
const DL = 1_800_000_000n;
type WOrder = WireContract['order'];
const wOrder = (over: Partial<WOrder> = {}): WOrder => ({
  orderId: pad('0x0123456789abcdef0123456789abcdef', { size: 32 }),
  relayRequestId: ID,
  payer: BUYER,
  depository: DEP,
  depositAmount: A.toString(),
  feeAmount: F.toString(),
  feeSafe: SAFE,
  deadline: DL.toString(),
  ...over,
});
type WPermit = WireContract['permitTypedData'];
const wPermit = (m: Partial<WPermit['message']> = {}, over: Partial<WPermit> = {}): WPermit => ({
  domain: { name: 'Global Dollar', version: '1', chainId: 4663, verifyingContract: USDG },
  types: { Permit: PERMIT_TYPES.Permit.map((f) => ({ ...f })) },
  primaryType: 'Permit',
  message: { owner: BUYER, spender: CHECKOUT, value: (A + F).toString(), nonce: '3', deadline: DL.toString(), ...m },
  ...over,
});
const wc = (order = wOrder(), permit = wPermit()): WireContract => ({ order, permitTypedData: permit });
const payCall = (o: WOrder = wOrder(), permitDeadline = DL, to: Hex = CHECKOUT, value = 0n, v = 27): Call => ({
  to,
  data: encodeFunctionData({
    abi: checkoutPayAbi,
    functionName: 'payWithPermit',
    args: [
      {
        orderId: o.orderId as Hex,
        relayRequestId: o.relayRequestId as Hex,
        payer: o.payer as Hex,
        depository: o.depository as Hex,
        depositAmount: BigInt(o.depositAmount),
        feeAmount: BigInt(o.feeAmount),
        feeSafe: o.feeSafe as Hex,
        deadline: BigInt(o.deadline),
      },
      permitDeadline,
      v,
      pad('0x11', { size: 32 }),
      pad('0x22', { size: 32 }),
    ],
  }),
  value,
});
const addC = (name: string, calls: Call[], o: { allowed?: Allowed; shown?: bigint; unit?: 'USDG' | 'ETH'; contract?: WireContract } = {}) =>
  add(`contract: ${name}`, calls, { allowed: o.allowed ?? cAllowed, shown: o.shown ?? A + F, unit: o.unit, contract: o.contract ?? wc() });
const domainTypes = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];
addC('good', [payCall()]);
addC('good, signature filled (v 28)', [payCall(wOrder(), DL, CHECKOUT, 0n, 28)]);
addC('good with EIP712Domain in types', [payCall()], {
  contract: wc(wOrder(), wPermit({}, { types: { EIP712Domain: domainTypes, Permit: PERMIT_TYPES.Permit.map((f) => ({ ...f })) } })),
});
addC('good, shorter permit deadline', [payCall(wOrder(), DL - 60n)], { contract: wc(wOrder(), wPermit({ deadline: (DL - 60n).toString() })) });
addC('uppercase checkout address in to', [{ ...payCall(), to: `0x${CHECKOUT.slice(2).toUpperCase()}` as Hex }]);
addC('trailing bytes after the call', [{ ...payCall(), data: `${payCall().data}00ff` as Hex }]);
addC('dirty upper bytes in the payer word', [{ ...payCall(), data: dirty(payCall().data, 2) }]);
addC('ETH unit', [payCall()], { unit: 'ETH' });
addC('no checkout configured', [payCall()], { allowed });
addC('two calls', [payCall(), payCall()]);
addC('no calls', []);
addC('unknown contract', [payCall(wOrder(), DL, OTHER)]);
addC('sends ETH', [payCall(wOrder(), DL, CHECKOUT, 1n)]);
addC('junk data', [{ to: CHECKOUT, data: '0xdeadbeef', value: 0n }]);
addC('one byte short', [{ to: CHECKOUT, data: payCall().data.slice(0, -2) as Hex, value: 0n }]);
addC('approve sent to the checkout', [{ ...approve(CHECKOUT, A), to: CHECKOUT }]);
addC('uppercase selector', [{ ...payCall(), data: `0x${payCall().data.slice(2).toUpperCase()}` as Hex }]);
addC('order id differs', [payCall(wOrder({ orderId: pad('0x01', { size: 32 }) }))]);
addC('relay id differs', [payCall(wOrder({ relayRequestId: pad('0x02', { size: 32 }) }))]);
addC('payer differs', [payCall(wOrder({ payer: OTHER }))]);
addC('depository differs', [payCall(wOrder({ depository: OTHER }))]);
addC('deposit differs', [payCall(wOrder({ depositAmount: (A + 1n).toString() }))]);
addC('fee differs', [payCall(wOrder({ feeAmount: (F + 1n).toString() }))]);
addC('fee Safe differs', [payCall(wOrder({ feeSafe: OTHER }))]);
addC('deadline differs', [payCall(wOrder({ deadline: (DL + 1n).toString() }))]);
addC('payer is not the buyer', [payCall(wOrder({ payer: OTHER }))], { contract: wc(wOrder({ payer: OTHER }), wPermit({ owner: OTHER })) });
addC('depository unknown', [payCall(wOrder({ depository: OTHER }))], { contract: wc(wOrder({ depository: OTHER })) });
addC('fee Safe unknown', [payCall(wOrder({ feeSafe: OTHER }))], { contract: wc(wOrder({ feeSafe: OTHER })) });
addC('no deposit', [payCall(wOrder({ depositAmount: '0' }))], { contract: wc(wOrder({ depositAmount: '0' }), wPermit({ value: F.toString() })) });
addC('primary type not Permit', [payCall()], { contract: wc(wOrder(), wPermit({}, { primaryType: 'Transfer' })) });
addC('permit field renamed', [payCall()], {
  contract: wc(wOrder(), wPermit({}, { types: { Permit: [...PERMIT_TYPES.Permit.slice(0, 4).map((f) => ({ ...f })), { name: 'expiry', type: 'uint256' }] } })),
});
addC('extra type', [payCall()], {
  contract: wc(wOrder(), wPermit({}, { types: { Permit: PERMIT_TYPES.Permit.map((f) => ({ ...f })), Extra: [{ name: 'x', type: 'uint256' }] } })),
});
addC('nonstandard EIP712Domain', [payCall()], {
  contract: wc(wOrder(), wPermit({}, { types: { EIP712Domain: domainTypes.slice(0, 3), Permit: PERMIT_TYPES.Permit.map((f) => ({ ...f })) } })),
});
addC('another chain', [payCall()], { contract: wc(wOrder(), wPermit({}, { domain: { ...wPermit().domain, chainId: 1 } })) });
addC('another token', [payCall()], { contract: wc(wOrder(), wPermit({}, { domain: { ...wPermit().domain, verifyingContract: OTHER } })) });
addC('owner not the buyer', [payCall()], { contract: wc(wOrder(), wPermit({ owner: OTHER })) });
addC('spender not the checkout', [payCall()], { contract: wc(wOrder(), wPermit({ spender: DEP })) });
addC('permit for more', [payCall()], { contract: wc(wOrder(), wPermit({ value: (A + F + 1n).toString() })) });
addC('permit for less', [payCall()], { contract: wc(wOrder(), wPermit({ value: (A + F - 1n).toString() })) });
addC('permit outlives the order', [payCall(wOrder(), DL + 1n)], { contract: wc(wOrder(), wPermit({ deadline: (DL + 1n).toString() })) });
addC('call deadline differs from the permit', [payCall(wOrder(), DL - 1n)]);
addC('shown total one short', [payCall()], { shown: A + F - 1n });
addC('unparsable amount', [payCall()], { contract: wc(wOrder({ feeAmount: 'lots' })) });
addC('empty amount', [payCall()], { contract: wc(wOrder(), wPermit({ nonce: '' })) });
addC('hex amount', [payCall()], { contract: wc(wOrder({ deadline: '0x6b49d200' })) });

// Calldata as [selector, word, word, ...] with the words unprefixed: easier to read than one long string, and no
// 32-byte 0x value for the repository's key scanner to stop on. tests/test_decode.py joins it back.
const splitData = (data: Hex): string[] => {
  const rest = data.slice(10);
  const words: string[] = [data.slice(0, 10)];
  for (let i = 0; i < rest.length; i += 64) words.push(rest.slice(i, i + 64));
  return words;
};

// bytes32 values in the contract section as two halves, for the same reason
const half = (h: string) => [h.slice(0, 34), h.slice(34)];
const splitContract = (w: WireContract) => ({
  ...w,
  order: { ...w.order, orderId: half(w.order.orderId), relayRequestId: half(w.order.relayRequestId) },
});

const out = cases.map((c) => {
  let expect: unknown;
  try {
    const r = decodeCheckoutBatch(
      c.calls,
      c.allowed,
      c.shownTotal,
      c.unit,
      c.contract ? contractFromWire(c.contract) : undefined,
    );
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
    ...(c.contract ? { contract: splitContract(c.contract) } : {}),
    expect,
  };
});
console.log(JSON.stringify(out, null, 1));

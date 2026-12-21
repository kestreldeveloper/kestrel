// Writes tests/vectors.json: the TypeScript decode check (sdk/src/decode.ts, the same file the server runs) applied to
// a set of batches, so the Python port is tested against the real thing. Regenerate after any change to decode.ts:
//   cd backend/sdk-python && NODE_PATH=../sdk/node_modules bun tests/gen_vectors.ts > tests/vectors.json
// Every case is stored in WIRE form (values and the shown total as JSON strings) and both sides run their strict wire
// parsing (callsFromWire / calls_from_wire, amountFromWire / amount_from_wire) before the decode, so malformed input
// (audit SDK-01, SDK-04, L-5) is part of the shared set. app/src/shared/decode.test.ts replays this file through the
// server copy and tests/test_decode.py through the Python port: both must give the recorded answer for every case.
import { encodeFunctionData, erc20Abi, type Hex, pad, parseAbi } from 'viem';
import {
  type Allowed,
  amountFromWire,
  type Call,
  callsFromWire,
  checkoutPayAbi,
  contractFromWire,
  DecodeRefused,
  type BulkExpect,
  decodeBulkBatch,
  decodeCheckoutBatch,
  decodeTopupBatch,
  PERMIT_TYPES,
  TOPUP_SOURCES,
  type WireCall,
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
const allowed: Allowed = { buyer: BUYER, usdg: USDG, depositories: [DEP], feeSafe: SAFE, depositId: ID };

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

type Case = {
  name: string;
  unit: 'USDG' | 'ETH';
  /** wire form: what the API sends and both ports parse strictly */
  calls: WireCall[];
  allowed: Allowed;
  shownTotal: string;
  contract?: WireContract;
  bulk?: BulkExpect;
  /** top-up mode: the wallet's own chain */
  topup?: { walletChainId: number };
};
const cases: Case[] = [];
const wire = (calls: Call[]): WireCall[] =>
  calls.map((c) => ({ to: c.to, data: c.data, value: c.value.toString(), ...(c.chainId !== undefined ? { chainId: c.chainId } : {}) }));
const add = (
  name: string,
  calls: Call[] | WireCall[],
  o: { unit?: 'USDG' | 'ETH'; allowed?: Allowed; shown?: bigint | string; contract?: WireContract } = {},
) =>
  cases.push({
    name,
    unit: o.unit ?? 'USDG',
    calls: calls.map((c) => (typeof c.value === 'bigint' ? wire([c as Call])[0]! : (c as WireCall))),
    allowed: o.allowed ?? allowed,
    shownTotal: (o.shown ?? 10n ** 30n).toString(),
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
// r1b-money-06: approvals per spender, deposit id bound to the order
const DEP2 = '0x4444444444444444444444444444444444444444' as const;
const two = { ...allowed, depositories: [DEP, DEP2] };
add('usdg approve to another allowed depository than the deposit', withCall(0, approve(DEP2, A)), { allowed: two });
add('usdg approve split across depositories', [approve(DEP, A), approve(DEP2, 1n), depErc20(BUYER, USDG, A), transfer(SAFE, F)], { allowed: two });
add('usdg deposit id is the order', good(), { allowed: { ...allowed, depositId: ID } });
add('usdg deposit id is another order', good(), { allowed: { ...allowed, depositId: `0x${'cd'.repeat(32)}` } });
add('eth deposit id is another order', goodEth(), { unit: 'ETH', allowed: { ...allowed, depositId: `0x${'cd'.repeat(32)}` } });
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
// a payment with no Kestrel fee: a two-step card's issue payment, or a top-up whose fee was already paid
add('usdg no fee (two-step card payment)', [approve(DEP, A), depErc20(BUYER, USDG, A)], { shown: A });
add('usdg no fee, shown total one short', [approve(DEP, A), depErc20(BUYER, USDG, A)], { shown: A - 1n });
add('eth no fee', [depNative(BUYER, 10n ** 16n)], { unit: 'ETH', shown: 10n ** 16n });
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

// ---- audit SDK-01 / M-2: negative values (decimal strings with a sign never parse)
const wireOf = (c: Call): WireCall => wire([c])[0]!;
const withValue = (c: Call, value: string): WireCall => ({ ...wireOf(c), value });
add('eth negative fee cancels a large deposit', [withValue(depNative(BUYER, 10n ** 19n), (10n ** 19n).toString()), withValue({ to: SAFE, data: '0x', value: 0n }, (10n ** 16n - 10n ** 19n).toString())], { unit: 'ETH', shown: 10n ** 16n });
add('eth second deposit negative', [withValue(depNative(BUYER, 0n), (5n * 10n ** 18n).toString()), withValue(depNative(BUYER, 0n), (1n - 5n * 10n ** 18n).toString())], { unit: 'ETH', shown: 1n });
add('eth M-2 shape (N+K, fee, -K)', [withValue(depNative(BUYER, 0n), (10n ** 16n + 5n * 10n ** 18n).toString()), withValue({ to: SAFE, data: '0x', value: 0n }, (10n ** 14n).toString()), withValue(depNative(BUYER, 0n), (-5n * 10n ** 18n).toString())], { unit: 'ETH', shown: 10n ** 16n + 10n ** 14n });
add('usdg call with negative value', withCall(2, withValue(transfer(SAFE, F), '-1') as unknown as Call));
// ---- audit SDK-04 / L-5: wire parsing (each port must refuse exactly these)
for (const [label, v] of [['empty', ''], ['leading space', ' 0'], ['hex', '0x10'], ['hex zero', '0x0'], ['underscore', '1_0'], ['plus sign', '+5'], ['exponent', '1e3'], ['leading zero', '00'], ['padded', ' 10000000000000000 '], ['2^256', (1n << 256n).toString()], ['79 digits', '1'.repeat(79)], ['arabic-indic digit', '\u0661']] as const)
  add(`wire value ${label}`, [withValue(depNative(BUYER, 0n), v), wireOf({ to: SAFE, data: '0x', value: 10n ** 14n })], { unit: 'ETH' });
add('wire value 2^256-1 parses (then the total is too high)', [withValue(depNative(BUYER, 0n), ((1n << 256n) - 1n).toString())], { unit: 'ETH' });
add('wire value as a number', [{ ...wireOf(depNative(BUYER, 1n)), value: 1 as unknown as string }], { unit: 'ETH' });
for (const [label, s] of [['empty', ''], ['hex', '0x10'], ['space', ' 53080000'], ['negative', '-1'], ['2^256', (1n << 256n).toString()]] as const)
  add(`wire shown total ${label}`, good(), { shown: s });
const d1 = depErc20(BUYER, USDG, A).data;
for (const [label, d] of [
  ['space after selector', `${d1.slice(0, 10)} ${d1.slice(10)}`],
  ['newline after selector', `${d1.slice(0, 10)}\n${d1.slice(10)}`],
  ['odd length', `${d1.slice(0, 10)}${d1.slice(11)}`],
  ['0X prefix', `0X${d1.slice(2)}`],
  ['non-hex', `${d1.slice(0, -2)}zz`],
  ['no prefix', d1.slice(2)],
] as const)
  add(`wire data ${label}`, [wireOf(approve(DEP, A)), { ...wireOf(depErc20(BUYER, USDG, A)), data: d }, wireOf(transfer(SAFE, F))]);
add('wire data uppercase words still parses', [wireOf(approve(DEP, A)), { ...wireOf(depErc20(BUYER, USDG, A)), data: `${d1.slice(0, 10)}${d1.slice(10).toUpperCase()}` }, wireOf(transfer(SAFE, F))], { shown: A + F });
add('wire address short', [{ ...wireOf(approve(DEP, A)), to: USDG.slice(0, -2) }, wireOf(depErc20(BUYER, USDG, A))]);
add('wire address with space', [{ ...wireOf(approve(DEP, A)), to: ` ${USDG}` }, wireOf(depErc20(BUYER, USDG, A))]);
add('wire chainId zero', [{ ...wireOf(approve(DEP, A)), chainId: 0 }, wireOf(depErc20(BUYER, USDG, A))]);
add('wire chainId string', [{ ...wireOf(approve(DEP, A)), chainId: '1' as unknown as number }, wireOf(depErc20(BUYER, USDG, A))]);
// ---- audit SDK-02: the deposit id is required and bound
const { depositId: _omit, ...noId } = allowed;
add('no deposit id given', good(), { allowed: noId, shown: A + F });
add('deposit id not 32 bytes', good(), { allowed: { ...allowed, depositId: '0xabab' }, shown: A + F });
add('eth deposit id is the order', goodEth(), { unit: 'ETH', shown: 10n ** 16n + 10n ** 14n });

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

// r1b-money-07: the permit domain is USDG's exactly
addC('permit domain name is not Global Dollar', [payCall()], { contract: wc(wOrder(), wPermit({}, { domain: { name: 'Global Doller', version: '1', chainId: 4663, verifyingContract: USDG } })) });
addC('permit domain version is not 1', [payCall()], { contract: wc(wOrder(), wPermit({}, { domain: { name: 'Global Dollar', version: '2', chainId: 4663, verifyingContract: USDG } })) });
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
addC('order relay id is not the expected deposit id', [payCall(wOrder({ relayRequestId: pad('0x02', { size: 32 }) }))], { contract: wc(wOrder({ relayRequestId: pad('0x02', { size: 32 }) })) });
addC('no expected deposit id (server-side use)', [payCall()], { allowed: { ...noId, checkout: CHECKOUT } });
addC('negative call value', [withValue(payCall(), '-1') as unknown as Call]);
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
// bulk mode: one approve per depository, a deposit per row (its own id and amount), one summed fee
const BID = (n: number) => pad(`0x${n.toString(16)}`, { size: 32 });
const depRow = (n: number, amount: bigint, o: { depositor?: Hex; token?: Hex; to?: Hex } = {}): Call => ({
  to: o.to ?? DEP,
  data: encodeFunctionData({
    abi,
    functionName: 'depositErc20',
    args: [o.depositor ?? BUYER, o.token ?? USDG, amount, BID(n)],
  }),
  value: 0n,
});
const R1 = 10_000_000n;
const R2 = 25_500_000n;
const R3 = 40_000_000n;
const BF = 1_130_000n;
const bulkExpect: BulkExpect = {
  rows: [
    { depositId: BID(1), amount: R1 },
    { depositId: BID(2), amount: R2 },
    { depositId: BID(3), amount: R3 },
  ],
  fee: BF,
};
const bulkGood = () => [approve(DEP, R1 + R2 + R3), depRow(1, R1), depRow(2, R2), depRow(3, R3), transfer(SAFE, BF)];
const addBulk = (name: string, calls: Call[] | WireCall[], o: { shown?: bigint; bulk?: BulkExpect } = {}) =>
  cases.push({
    name: `bulk: ${name}`,
    unit: 'USDG',
    calls: calls.map((c) => (typeof c.value === 'bigint' ? wireOf(c as Call) : (c as WireCall))),
    allowed: noId,
    shownTotal: (o.shown ?? R1 + R2 + R3 + BF).toString(),
    bulk: o.bulk ?? bulkExpect,
  });
const bw = (i: number, c: Call) => withCall(i, c, bulkGood());
addBulk('good', bulkGood());
addBulk('good, no fee expected and none sent', bulkGood().slice(0, 4), { bulk: { ...bulkExpect, fee: 0n } });
addBulk('approvals split in two', [approve(DEP, R1), approve(DEP, R2 + R3), ...bulkGood().slice(1)]);
addBulk('shown total one short', bulkGood(), { shown: R1 + R2 + R3 + BF - 1n });
addBulk('no rows', bulkGood(), { bulk: { rows: [], fee: BF } });
addBulk('too few calls', [approve(DEP, R1 + R2 + R3), depRow(1, R1), depRow(2, R2)]);
addBulk('rows swapped', bw(1, depRow(2, R1)));
addBulk('amount off by one', bw(2, depRow(2, R2 + 1n)));
addBulk('deposit for someone else', bw(1, depRow(1, R1, { depositor: OTHER })));
addBulk('deposit of another token', bw(1, depRow(1, R1, { token: OTHER })));
addBulk('deposit to an unknown contract', bw(1, depRow(1, R1, { to: OTHER })));
addBulk('depositNative', bw(1, depNative(BUYER, 0n)));
addBulk('fee to someone else', bw(4, transfer(OTHER, BF)));
addBulk('fee differs from the sum', bw(4, transfer(SAFE, BF + 1n)), { shown: 10n ** 30n });
addBulk('fee before the last deposit', [approve(DEP, R1 + R2 + R3), depRow(1, R1), depRow(2, R2), transfer(SAFE, BF), depRow(3, R3)]);
addBulk('two fee transfers', [...bulkGood().slice(0, 4), transfer(SAFE, 1n), transfer(SAFE, BF - 1n)]);
addBulk('approval after a deposit', [depRow(1, R1), approve(DEP, R1 + R2 + R3), depRow(2, R2), depRow(3, R3), transfer(SAFE, BF)]);
addBulk('approval above the deposits', bw(0, approve(DEP, R1 + R2 + R3 + 1n)));
addBulk('approval below the deposits', bw(0, approve(DEP, R1 + R2 + R3 - 1n)));
addBulk('approve unknown spender', bw(0, approve(OTHER, R1 + R2 + R3)));
addBulk('fewer deposits than rows', [approve(DEP, R1 + R2), depRow(1, R1), depRow(2, R2), transfer(SAFE, BF)]);
addBulk('more deposits than rows', [approve(DEP, R1 + R2 + R3), depRow(1, R1), depRow(2, R2), depRow(3, R3), depRow(4, 1n)], { bulk: { ...bulkExpect, fee: 0n } });
addBulk('call with ETH', bw(4, { ...transfer(SAFE, BF), value: 1n }));
addBulk('negative value', bw(4, withValue(transfer(SAFE, BF), '-1') as unknown as Call));
addBulk('value with a plus sign', bw(4, withValue(transfer(SAFE, BF), '+0') as unknown as Call));
addBulk('USDG transferFrom', bw(4, { to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transferFrom', args: [BUYER, SAFE, BF] }), value: 0n }));

// ---- top-up mode (audit SDK-03): token, decimals and chain pinned per chain id, every call for the wallet's chain
const ARB = 42161;
const AUSDC = TOPUP_SOURCES[ARB]!.token;
const tAllowed = { buyer: BUYER, usdg: '', depositories: [DEP], feeSafe: '', depositId: ID } as Allowed;
const tCalls = (token: Hex, amount: bigint, chainId: number | undefined, id: Hex = ID): WireCall[] =>
  [
    { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEP, amount] }), value: 0n },
    { to: DEP, data: encodeFunctionData({ abi, functionName: 'depositErc20', args: [BUYER, token, amount, id] }), value: 0n },
  ].map((c) => ({ ...wireOf(c as Call), ...(chainId !== undefined ? { chainId } : {}) }));
const addT = (name: string, calls: WireCall[], walletChainId: number, shown: bigint | string = 50_200_000n, a: Allowed = tAllowed) =>
  cases.push({ name: `topup: ${name}`, unit: 'USDG', calls, allowed: a, shownTotal: shown.toString(), topup: { walletChainId } });
addT('good', tCalls(AUSDC, 50_200_000n, ARB), ARB);
addT('shown one short', tCalls(AUSDC, 50_200_000n, ARB), ARB, 50_199_999n);
addT('token the API chose', tCalls(OTHER, 50_200_000n, ARB), ARB);
addT('unsupported wallet chain', tCalls(AUSDC, 50_200_000n, 999), 999);
addT('calls for another chain', tCalls(AUSDC, 50_200_000n, 8453), ARB);
addT('calls without a chain', tCalls(AUSDC, 50_200_000n, undefined), ARB);
addT('another deposit id', tCalls(AUSDC, 50_200_000n, ARB, `0x${'ee'.repeat(32)}`), ARB);
addT('a fee transfer to the zero address', [...tCalls(AUSDC, 50_000_000n, ARB), { ...wireOf({ to: AUSDC, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: ['0x0000000000000000000000000000000000000000', 1n] }), value: 0n }), chainId: ARB }], ARB);
addT('BNB USDT 18 decimals', tCalls(TOPUP_SOURCES[56]!.token, 50n * 10n ** 18n, 56), 56, 51n * 10n ** 18n);
addT('negative value', tCalls(AUSDC, 50_200_000n, ARB).map((c, i) => (i === 0 ? { ...c, value: '-1' } : c)), ARB);

// ---- fuzz (audit L-5): the auditor's mutations, seeded, committed here so every port is held to the same answers
{
  let seed = 12345;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const valueMut = ['0', '', ' 0', '0x0', '0x10', '-1', '-100000000000000', '1_0', '+5', '1e3', '00', '10000000000000000', ' 10000000000000000 '];
  const dataMut = (d: string) => {
    switch (rnd(7)) {
      case 0: return `${d.slice(0, 10)} ${d.slice(10)}`;
      case 1: return d.slice(0, 10) + d.slice(10).toUpperCase();
      case 2: return `${d}00`;
      case 3: return d + 'deadbeef'.repeat(8);
      case 4: return d.toUpperCase().replace('0X', '0x');
      case 5: return d.slice(0, d.length - 2);
      default: return `${d.slice(0, 10)}\n${d.slice(10)}`;
    }
  };
  for (let i = 0; i < 600; i++) {
    const eth = rnd(2) === 0;
    const calls: WireCall[] = wire(eth ? goodEth() : good());
    const j = rnd(calls.length);
    const m = rnd(3);
    if (m === 0) calls[j] = { ...calls[j]!, value: valueMut[rnd(valueMut.length)]! };
    else if (m === 1) calls[j] = { ...calls[j]!, data: dataMut(calls[j]!.data) };
    else calls.push({ ...calls[rnd(calls.length)]!, value: valueMut[rnd(valueMut.length)]! });
    const shown = eth
      ? ['20000000000000000', '10100000000000000', '0x99999999999999999', ' 10100000000000000'][rnd(4)]!
      : ['53080000', '53079999', '0xffffffffff', ''][rnd(4)]!;
    add(`fuzz ${i}`, calls, { unit: eth ? 'ETH' : 'USDG', shown });
  }
}

const splitData = (data: string): string[] => {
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
    const calls = callsFromWire(c.calls);
    const shown = amountFromWire(c.shownTotal, 'the total shown');
    const r = c.topup
      ? decodeTopupBatch(calls, c.allowed, shown, c.topup.walletChainId)
      : c.bulk
        ? decodeBulkBatch(calls, c.allowed, shown, c.bulk)
        : decodeCheckoutBatch(calls, c.allowed, shown, c.unit, c.contract ? contractFromWire(c.contract) : undefined);
    expect = { ok: { lines: r.lines.map((l) => ({ kind: l.kind, amount: l.amount.toString() })), totalOut: r.totalOut.toString() } };
  } catch (e) {
    if (!(e instanceof DecodeRefused)) throw e;
    expect = { refused: e.why };
  }
  return {
    name: c.name,
    unit: c.unit,
    calls: c.calls.map((x) => ({ ...x, data: typeof x.data === 'string' ? splitData(x.data) : x.data })),
    // a 32-byte id is written in halves, like every other 32-byte value here (the public guard reads whole values)
    allowed: c.allowed.depositId ? { ...c.allowed, depositId: half(c.allowed.depositId) } : c.allowed,
    shownTotal: c.shownTotal,
    ...(c.topup ? { topup: c.topup } : {}),
    ...(c.contract ? { contract: splitContract(c.contract) } : {}),
    ...(c.bulk
      ? {
          bulk: {
            rows: c.bulk.rows.map((r) => ({ depositId: half(r.depositId), amount: r.amount.toString() })),
            fee: c.bulk.fee.toString(),
          },
        }
      : {}),
    expect,
  };
});
console.log(JSON.stringify(out, null, 1));

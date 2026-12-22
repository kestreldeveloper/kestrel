// Writes tests/card_topup_vectors.json: the TypeScript SDK's verifyCardTopup (sdk/src/index.ts) applied to a set of
// two-step card payments (the card payment with no fee, the top-up payment with the fee), so the Python port's
// verify_card_topup gives the same answer for every case. Regenerate after any change to verifyCardTopup or checkFee:
//   cd backend/sdk-python && NODE_PATH=../sdk/node_modules bun tests/gen_card_topup_vectors.ts > tests/card_topup_vectors.json
// sdk/src/card-topup.test.ts and tests/test_card_topup.py replay it. Like vectors.json, calldata is stored as
// [selector, word, ...] and every 32-byte value as two halves (the public guard flags whole 32-byte hex).
import { encodeFunctionData, erc20Abi, type Hex, parseAbi } from 'viem';
import { DecodeRefused } from '../../sdk/src/decode';
import { type CardTopupExpect, type Order, ROBINHOOD, verifyCardTopup } from '../../sdk/src/index';

const USDG = ROBINHOOD.usdg;
const DEP = ROBINHOOD.relayDepository;
const SAFE = '0x00000000000000000000000000000000000fee05';
const BUYER = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const ID = `0x${'ab'.repeat(32)}` as Hex;
const abi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);
const CARD = 50_000_000n;
const FEE = 750_000n; // ceil(50 USD x 150 / 10000)
const A = 51_640_000n; // the top-up invoice (face + 3% + 0.10) plus Relay

const approve = (amount: bigint) =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEP, amount] });
const deposit = (amount: bigint, who: Hex = BUYER) =>
  encodeFunctionData({ abi, functionName: 'depositErc20', args: [who, USDG, amount, ID] });
const fee = (amount: bigint, to: Hex = SAFE) =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] });

function order(o: { fee?: bigint; leg?: string; parent?: string; card?: bigint; amount?: bigint; asset?: 'USDG' | 'ETH' } = {}): Order {
  const f = o.fee ?? FEE;
  const asset = o.asset ?? 'USDG';
  const calls =
    asset === 'ETH'
      ? [
          { to: DEP, data: encodeFunctionData({ abi, functionName: 'depositNative', args: [BUYER, ID] }), value: (10n ** 16n).toString() },
          ...(f > 0n ? [{ to: SAFE as Hex, data: '0x' as Hex, value: (10n ** 14n).toString() }] : []),
        ]
      : [
          { to: USDG, data: approve(o.amount ?? A), value: '0' },
          { to: DEP, data: deposit(o.amount ?? A), value: '0' },
          ...(f > 0n ? [{ to: USDG, data: fee(f), value: '0' }] : []),
        ];
  const total = asset === 'ETH' ? 10n ** 16n + (f > 0n ? 10n ** 14n : 0n) : (o.amount ?? A) + f;
  return {
    orderId: 'ord_00000000000000000000000000000002',
    status: 'built',
    lockedUntil: '2026-12-21T00:15:00.000Z',
    fees: {
      cardMicros: (o.card ?? CARD).toString(),
      providerFeeMicros: '1600000',
      relayFeeMicros: '40000',
      kestrelFeeMicros: f.toString(),
      totalMicros: ((o.amount ?? A) + f).toString(),
      maxTotalMicros: ((o.amount ?? A) + f + 2_000_000n).toString(),
    },
    pay: { asset, amount: total.toString(), decimals: asset === 'ETH' ? 18 : 6 },
    relayRequestId: ID,
    depositId: ID,
    batchHash: ID,
    calls: calls as Order['calls'],
    leg: (o.leg ?? 'topup') as 'topup',
    ...(o.parent === '' ? {} : { parentOrderId: o.parent ?? 'ord_00000000000000000000000000000001' }),
  };
}

const PARENT = 'ord_00000000000000000000000000000001';
const base: CardTopupExpect = { parentOrderId: PARENT, cardMicros: CARD.toString() };
type Case = { name: string; order: Order; buyer: string; expect: CardTopupExpect };
const cases: Case[] = [
  { name: 'top-up with the whole fee', order: order(), buyer: BUYER, expect: base },
  { name: 'top-up with no fee (fee paid with the card)', order: order({ fee: 0n }), buyer: BUYER, expect: { ...base, cardPaymentFeeMicros: FEE.toString() } },
  { name: 'top-up fee plus the card payment fee above the rate', order: order(), buyer: BUYER, expect: { ...base, cardPaymentFeeMicros: '1' } },
  { name: 'top-up fee one above the rate', order: order({ fee: FEE + 1n }), buyer: BUYER, expect: base },
  { name: 'top-up at a lower pinned rate', order: order(), buyer: BUYER, expect: { ...base, maxFeeBps: 100 } },
  { name: 'not a top-up (the card payment)', order: order({ leg: 'card', fee: 0n }), buyer: BUYER, expect: base },
  { name: 'top-up of another card', order: order({ parent: 'ord_00000000000000000000000000000009' }), buyer: BUYER, expect: base },
  { name: 'top-up naming no card', order: order({ parent: '' }), buyer: BUYER, expect: base },
  { name: 'top-up for another card amount', order: order({ card: CARD + 1n }), buyer: BUYER, expect: base },
  { name: 'top-up for another buyer', order: order(), buyer: OTHER, expect: base },
  { name: 'top-up asked in ETH, shown in USDG', order: order(), buyer: BUYER, expect: { ...base, asset: 'ETH' } },
  { name: 'eth top-up with no fee', order: order({ asset: 'ETH', fee: 0n }), buyer: BUYER, expect: base },
  { name: 'eth top-up with a fee', order: order({ asset: 'ETH' }), buyer: BUYER, expect: base },
  { name: 'top-up deposit id is another order', order: order(), buyer: BUYER, expect: { ...base, depositId: `0x${'cd'.repeat(32)}` } },
  { name: 'top-up with a negative fee already paid', order: order(), buyer: BUYER, expect: { ...base, cardPaymentFeeMicros: '-1' } },
  { name: 'repeat top-up with the whole fee, the card fee used up by the first', order: order(), buyer: BUYER, expect: { ...base, cardPaymentFeeMicros: FEE.toString(), creditedTopups: 1 } },
  { name: 'repeat top-up fee one above the rate', order: order({ fee: FEE + 1n }), buyer: BUYER, expect: { ...base, cardPaymentFeeMicros: FEE.toString(), creditedTopups: 1 } },
  { name: 'first top-up with the whole fee, though the card payment carried it', order: order(), buyer: BUYER, expect: { ...base, cardPaymentFeeMicros: FEE.toString(), creditedTopups: 0 } },
  { name: 'first top-up of less than the face value, with no fee', order: order({ fee: 0n, card: 25_000_000n }), buyer: BUYER, expect: { ...base, cardMicros: '25000000', cardPaymentFeeMicros: FEE.toString() } },
  { name: 'top-up with a negative number of earlier top-ups', order: order(), buyer: BUYER, expect: { ...base, creditedTopups: -1 } },
];

const splitData = (data: string): string[] => {
  const words = [data.slice(0, 10)];
  for (let i = 10; i < data.length; i += 64) words.push(data.slice(i, i + 64));
  return words;
};
const half = (h: string) => [h.slice(0, 34), h.slice(34)];
const wireOrder = (o: Order) => ({
  ...o,
  relayRequestId: half(o.relayRequestId),
  depositId: half(o.depositId),
  batchHash: half(o.batchHash),
  calls: o.calls.map((c) => ({ ...c, data: splitData(c.data) })),
});

const out = cases.map((c) => {
  let expect: unknown;
  try {
    const d = verifyCardTopup(c.order, c.buyer, SAFE, c.expect);
    expect = { ok: { lines: d.lines.map((l) => ({ kind: l.kind, amount: l.amount.toString() })), totalOut: d.totalOut.toString() } };
  } catch (e) {
    if (!(e instanceof DecodeRefused)) throw e;
    expect = { refused: e.why };
  }
  return {
    name: c.name,
    order: wireOrder(c.order),
    buyer: c.buyer,
    feeSafe: SAFE,
    check: { ...c.expect, ...(c.expect.depositId ? { depositId: half(c.expect.depositId) } : {}) },
    expect,
  };
});
console.log(JSON.stringify(out, null, 1));

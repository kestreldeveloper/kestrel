// Writes tests/receipt_vectors.json: receipt leaves from the TypeScript SDK (sdk/src/receipts.ts) and hourly trees from
// the server (app/src/modules/receipts/leaf.ts), so the Python port, the SDK and the server are tested against one set.
// Regenerate after any change to either file:
//   cd backend/sdk-python && NODE_PATH=../sdk/node_modules bun tests/gen_receipt_vectors.ts > tests/receipt_vectors.json
// sdk/src/receipts.test.ts, app/src/modules/receipts/leaf.test.ts and tests/test_receipts.py replay it. Like vectors.json,
// every 32-byte value is stored as two halves ["0x" + 32 hex, 32 hex] (the public guard flags whole 32-byte hex as a
// possible key); the readers join them back.
import { keccak256, toHex } from 'viem';
import { hourRoot, proofFor } from '../../app/src/modules/receipts/leaf';
import { type ReceiptFields, receiptLeaf } from '../../sdk/src/receipts';

const word = (s: string) => keccak256(toHex(s)).toLowerCase();
const hex = (n: number, bytes: number) => `0x${n.toString(16).padStart(bytes * 2, '0')}`;

function fields(i: number, over: Partial<ReceiptFields> = {}): ReceiptFields {
  return {
    chainId: 4663,
    orderId: `ord_${word(`order ${i}`).slice(2, 34)}`,
    payer: word(`payer ${i}`).slice(0, 42),
    payWith: i % 3 === 0 ? 'ETH' : 'USDG',
    amountIn: i % 3 === 0 ? (10n ** 16n + BigInt(i)).toString() : String(52_330_000 + i),
    fee: i % 3 === 0 ? (10n ** 14n).toString() : String(750_000 + i),
    relayRequestId: word(`relay ${i}`),
    txHash: i % 5 === 4 ? `0x${'0'.repeat(64)}` : word(`tx ${i}`),
    landedAt: 1_766_160_000 + 37 * i,
    ...over,
  };
}

const leaves = Array.from({ length: 12 }, (_, i) => {
  const f = fields(i);
  return { fields: f, leaf: receiptLeaf(f) };
});
// edge values: maximum amounts, chain 46630, landedAt 0
leaves.push(
  (() => {
    const f = fields(99, {
      chainId: 46630,
      amountIn: (2n ** 256n - 1n).toString(),
      fee: '0',
      landedAt: 0,
      payer: hex(0, 20),
    });
    return { fields: f, leaf: receiptLeaf(f) };
  })(),
);

const invalid: { why: string; fields: unknown }[] = [
  {
    why: 'upper-case payer',
    fields: { ...fields(1), payer: fields(1).payer.toUpperCase().replace('0X', '0x') },
  },
  { why: 'short order id', fields: { ...fields(1), orderId: 'ord_abc' } },
  { why: 'payWith BTC', fields: { ...fields(1), payWith: 'BTC' } },
  { why: 'negative amount', fields: { ...fields(1), amountIn: '-1' } },
  { why: 'leading zero', fields: { ...fields(1), fee: '01' } },
  { why: 'amount over uint256', fields: { ...fields(1), amountIn: (2n ** 256n).toString() } },
  { why: 'fraction second', fields: { ...fields(1), landedAt: 1.5 } },
  { why: 'short tx hash', fields: { ...fields(1), txHash: '0x12' } },
  { why: 'chain 0', fields: { ...fields(1), chainId: 0 } },
];
for (const c of invalid) {
  let threw = false;
  try {
    receiptLeaf(c.fields as ReceiptFields);
  } catch {
    threw = true;
  }
  if (!threw) throw new Error(`vector "${c.why}" was accepted`);
}

const trees = [1, 2, 3, 5, 8, 13].map((n) => {
  const ls = leaves.slice(0, n).map((l) => l.leaf);
  return {
    leaves: ls,
    root: hourRoot(ls),
    proofs: ls.map((l) => proofFor(ls, l)),
  };
});

const halves = (_k: string, v: unknown) =>
  typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v) ? [v.slice(0, 34), v.slice(34)] : v;
const out = {
  version: 'kestrel.receipt.v1',
  tag: word('kestrel.receipt.v1'),
  leaves,
  invalid,
  trees,
  emptyRoot: hourRoot([]),
};
process.stdout.write(`${JSON.stringify(out, halves, 2)}\n`);

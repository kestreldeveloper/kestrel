import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SimpleMerkleTree, StandardMerkleTree } from '@openzeppelin/merkle-tree';
import fc from 'fast-check';
import { type Hex, keccak256, toHex } from 'viem';
import {
  buildTree,
  checkFields,
  hourRoot,
  processProof,
  proofFor,
  RECEIPT_LEAF_ABI,
  RECEIPT_LEAF_TAG,
  type ReceiptFields,
  receiptLeaf,
  verifyReceipt,
  ZERO_ROOT,
} from './leaf';

const word = (s: string) => keccak256(toHex(s)).toLowerCase() as Hex;
const hex = (n: number, bytes: number) => `0x${n.toString(16).padStart(bytes * 2, '0')}`;

function fields(i: number, over: Partial<ReceiptFields> = {}): ReceiptFields {
  return {
    chainId: 4663,
    orderId: `ord_${hex(i + 1, 16).slice(2)}`,
    payer: hex(0x1000 + i, 20),
    payWith: i % 3 === 0 ? 'ETH' : 'USDG',
    amountIn: String(52_330_000 + i),
    fee: String(750_000 + i),
    relayRequestId: word(`rr${i}`),
    txHash: word(`tx${i}`),
    landedAt: 1_766_160_000 + i,
    ...over,
  };
}

const values = (f: ReceiptFields) => [
  RECEIPT_LEAF_TAG,
  String(f.chainId),
  `0x${f.orderId.slice(4)}`,
  f.payer,
  f.payWith === 'USDG' ? '0' : '1',
  f.amountIn,
  f.fee,
  f.relayRequestId,
  f.txHash,
  String(f.landedAt),
];

describe('receipt leaf', () => {
  test('the tag is keccak256("kestrel.receipt.v1")', () => {
    expect(RECEIPT_LEAF_TAG).toBe(keccak256(toHex('kestrel.receipt.v1')));
  });

  test('the double hash matches an independent ABI encoder (OpenZeppelin StandardMerkleTree leafHash)', () => {
    const types = RECEIPT_LEAF_ABI.map((t) => t.type);
    for (let i = 0; i < 12; i++) {
      const f = fields(i);
      const tree = StandardMerkleTree.of([values(f)], types);
      expect(receiptLeaf(f)).toBe(tree.leafHash(values(f)) as Hex);
    }
  });

  test('every field is in the leaf: changing any one changes the hash', () => {
    const base = fields(7);
    const l = receiptLeaf(base);
    const changes: Partial<ReceiptFields>[] = [
      { chainId: 46630 },
      { orderId: fields(8).orderId },
      { payer: hex(0x99, 20) },
      { payWith: 'ETH' },
      { amountIn: '1' },
      { fee: '1' },
      { relayRequestId: word('x') },
      { txHash: word('y') },
      { landedAt: base.landedAt + 1 },
    ];
    for (const c of changes) expect(receiptLeaf({ ...base, ...c })).not.toBe(l);
  });

  test('fields that do not fit their ABI type are refused', () => {
    const bad: Partial<ReceiptFields>[] = [
      { chainId: 0 },
      { orderId: 'ord_xyz' },
      { orderId: `ord_${'A'.repeat(32)}` },
      { payer: '0x12' },
      { payer: hex(1, 20).toUpperCase() },
      { payWith: 'BTC' as never },
      { amountIn: '-1' },
      { amountIn: '01' },
      { fee: (2n ** 256n).toString() },
      { relayRequestId: '0x12' },
      { txHash: 'nope' },
      { landedAt: -1 },
      { landedAt: 1.5 },
    ];
    for (const b of bad) expect(() => checkFields({ ...fields(1), ...b })).toThrow();
  });
});

describe('hourly tree', () => {
  test('an empty hour has the zero root; one leaf is its own root with an empty proof', () => {
    expect(hourRoot([])).toBe(ZERO_ROOT);
    const l = receiptLeaf(fields(1));
    expect(hourRoot([l])).toBe(l);
    expect(proofFor([l], l)).toEqual([]);
    expect(verifyReceipt(fields(1), [], l)).toBe(true);
    expect(verifyReceipt(fields(1), [], ZERO_ROOT)).toBe(false);
  });

  test('root and proofs are node for node those of OpenZeppelin SimpleMerkleTree (MerkleProof.verify)', () => {
    for (const n of [2, 3, 4, 5, 7, 8, 13, 32]) {
      const leaves = Array.from({ length: n }, (_, i) => receiptLeaf(fields(i)));
      const oz = SimpleMerkleTree.of(leaves);
      expect(hourRoot(leaves)).toBe(oz.root as Hex);
      for (const [i, l] of leaves.entries()) {
        expect(proofFor(leaves, l)).toEqual(oz.getProof(i) as Hex[]);
        expect(SimpleMerkleTree.verify(oz.root, l, proofFor(leaves, l))).toBe(true);
      }
    }
  });

  test('a leaf not in the hour has no proof; duplicates are refused', () => {
    const leaves = [1, 2, 3].map((i) => receiptLeaf(fields(i)));
    expect(() => proofFor(leaves, receiptLeaf(fields(9)))).toThrow();
    expect(() => buildTree([leaves[0] as Hex, leaves[0] as Hex])).toThrow();
  });
});

describe('properties', () => {
  const sets = fc
    .uniqueArray(fc.integer({ min: 0, max: 1_000_000 }), { minLength: 1, maxLength: 40 })
    .map((ids) => ids.map((i) => fields(i)));

  test('the root does not depend on the order the receipts are read in', () => {
    fc.assert(
      fc.property(sets, fc.integer(), (fs, seed) => {
        const leaves = fs.map(receiptLeaf);
        const shuffled = [...leaves].sort((a, b) =>
          (BigInt(a) ^ BigInt(seed)) < (BigInt(b) ^ BigInt(seed)) ? -1 : 1,
        );
        expect(hourRoot(shuffled)).toBe(hourRoot(leaves));
        expect(hourRoot([...leaves].reverse())).toBe(hourRoot(leaves));
      }),
      { numRuns: 200 },
    );
  });

  test('every receipt verifies with its proof; any changed field or a proof from another receipt fails', () => {
    fc.assert(
      fc.property(sets, fc.nat(), (fs, pick) => {
        const leaves = fs.map(receiptLeaf);
        const root = hourRoot(leaves);
        for (const f of fs) expect(verifyReceipt(f, proofFor(leaves, receiptLeaf(f)), root)).toBe(true);
        const f = fs[pick % fs.length] as ReceiptFields;
        const proof = proofFor(leaves, receiptLeaf(f));
        expect(verifyReceipt({ ...f, amountIn: (BigInt(f.amountIn) + 1n).toString() }, proof, root)).toBe(
          false,
        );
        expect(verifyReceipt({ ...f, payer: hex(0xdead, 20) }, proof, root)).toBe(false);
        if (fs.length > 2) {
          const g = fs[(pick + 1) % fs.length] as ReceiptFields;
          expect(verifyReceipt(g, proof, root)).toBe(false);
        }
      }),
      { numRuns: 150 },
    );
  });

  test('leaves and inner nodes are separate: no inner node is a leaf, and a receipt never verifies from a sub-path', () => {
    fc.assert(
      fc.property(
        sets.filter((s) => s.length >= 2),
        (fs) => {
          const leaves = fs.map(receiptLeaf);
          const tree = buildTree(leaves);
          const inner = tree.slice(0, tree.length - leaves.length);
          const leafSet = new Set(leaves.map((l) => l.toLowerCase()));
          for (const n of inner) expect(leafSet.has(n)).toBe(false);
          // an inner node with the path above it folds to the root (a raw-hash verifier would accept it) ...
          const root = tree[0] as Hex;
          for (let i = 1; i < inner.length; i++) {
            const path: Hex[] = [];
            for (let j = i; j > 0; j = Math.floor((j - 1) / 2)) path.push(tree[j - (-1) ** (j % 2)] as Hex);
            expect(processProof(tree[i] as Hex, path)).toBe(root);
            // ... but verification starts from the receipt's own fields, so that path proves no receipt
            for (const f of fs) expect(verifyReceipt(f, path, root)).toBe(false);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('shared vectors (sdk-python/tests/receipt_vectors.json)', () => {
  const V = JSON.parse(
    readFileSync(join(import.meta.dir, '../../../../sdk-python/tests/receipt_vectors.json'), 'utf8'),
    // 32-byte values are stored as two halves (gen_receipt_vectors.ts)
    (_k: string, v: unknown) =>
      Array.isArray(v) &&
      v.length === 2 &&
      /^0x[0-9a-fA-F]{32}$/.test(String(v[0])) &&
      /^[0-9a-fA-F]{32}$/.test(String(v[1]))
        ? `${v[0]}${v[1]}`
        : v,
  ) as {
    tag: Hex;
    leaves: { fields: ReceiptFields; leaf: Hex }[];
    invalid: { fields: ReceiptFields }[];
    trees: { leaves: Hex[]; root: Hex; proofs: Hex[][] }[];
    emptyRoot: Hex;
  };

  test('the server leaf and tree agree with the SDK and Python vectors', () => {
    expect(RECEIPT_LEAF_TAG).toBe(V.tag);
    for (const l of V.leaves) expect(receiptLeaf(l.fields)).toBe(l.leaf);
    for (const c of V.invalid) expect(() => receiptLeaf(c.fields)).toThrow();
    expect(hourRoot([])).toBe(V.emptyRoot);
    for (const t of V.trees) {
      expect(hourRoot(t.leaves)).toBe(t.root);
      for (const [i, l] of t.leaves.entries()) expect(proofFor(t.leaves, l)).toEqual(t.proofs[i] as Hex[]);
    }
  });
});

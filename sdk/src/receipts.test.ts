import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hex } from 'viem';
import {
  processReceiptProof,
  RECEIPT_LEAF_TAG,
  type ReceiptChainReader,
  type ReceiptFields,
  type ReceiptProof,
  receiptLeaf,
  verifyReceiptOnChain,
  verifyReceiptProof,
} from './receipts';

// the shared vectors (sdk-python/tests/gen_receipt_vectors.ts): leaves from this file, trees from the server; 32-byte
// values are stored as two halves and joined here
const joinHalves = (_k: string, v: unknown) =>
  Array.isArray(v) &&
  v.length === 2 &&
  /^0x[0-9a-fA-F]{32}$/.test(String(v[0])) &&
  /^[0-9a-fA-F]{32}$/.test(String(v[1]))
    ? `${v[0]}${v[1]}`
    : v;
const V = JSON.parse(
  readFileSync(join(import.meta.dir, '../../sdk-python/tests/receipt_vectors.json'), 'utf8'),
  joinHalves,
) as {
  tag: Hex;
  leaves: { fields: ReceiptFields; leaf: Hex }[];
  invalid: { why: string; fields: ReceiptFields }[];
  trees: { leaves: Hex[]; root: Hex; proofs: Hex[][] }[];
};
const ANCHOR = '0x00000000000000000000000000000000000a4c01' as const;

function proofOf(i: number, tree = V.trees[4] as (typeof V.trees)[number]): ReceiptProof {
  const l = V.leaves[i] as { fields: ReceiptFields; leaf: Hex };
  return {
    orderId: l.fields.orderId,
    status: 'anchored',
    chainId: 4663,
    anchor: ANCHOR,
    version: 'kestrel.receipt.v1',
    hour: 490_600,
    hourStart: '2025-12-19T16:00:00.000Z',
    receipt: l.fields,
    leaf: l.leaf,
    proof: tree.proofs[i] as Hex[],
    root: tree.root,
    leafCount: tree.leaves.length,
    anchored: true,
    anchorTx: null,
  };
}

/** A chain holding `root` at the hour (or not anchored). */
const chain = (root: Hex | null): ReceiptChainReader & { tags: string[] } => {
  const tags: string[] = [];
  return {
    tags,
    async readContract(a) {
      tags.push(a.blockTag ?? 'latest');
      if (a.functionName === 'isAnchored') return root !== null;
      return root ?? `0x${'0'.repeat(64)}`;
    },
  };
};

describe('receipt vectors', () => {
  test('tag and every leaf match; malformed fields are refused', () => {
    expect(RECEIPT_LEAF_TAG).toBe(V.tag);
    for (const l of V.leaves) expect(receiptLeaf(l.fields)).toBe(l.leaf);
    for (const c of V.invalid) expect(() => receiptLeaf(c.fields)).toThrow();
  });

  test('every proof folds to its tree root', () => {
    for (const t of V.trees)
      for (const [i, l] of t.leaves.entries())
        expect(processReceiptProof(l, t.proofs[i] as Hex[])).toBe(t.root);
  });
});

describe('verify', () => {
  test('a good proof verifies against the chain root (read at the safe block by default)', async () => {
    const p = proofOf(3);
    expect(verifyReceiptProof(p, { orderId: p.orderId, chainId: 4663 })).toBe(V.leaves[3]?.leaf as Hex);
    const c = chain(p.hour === null ? null : p.root);
    expect(await verifyReceiptOnChain(p, c, ANCHOR, { chainId: 4663 })).toBe(true);
    expect(c.tags).toEqual(['safe', 'safe']);
  });

  test('on chain check of a named order: a valid receipt of another order throws before the chain is asked', async () => {
    const p = proofOf(3);
    const c = chain(p.hour === null ? null : p.root);
    const other = V.leaves[2]?.fields.orderId as string;
    await expect(verifyReceiptOnChain(p, c, ANCHOR, { orderId: other })).rejects.toThrow('another order');
    expect(c.tags).toEqual([]);
    expect(await verifyReceiptOnChain(p, c, ANCHOR, { orderId: p.orderId })).toBe(true);
  });

  test('false when the chain does not hold the root, or the hour is not anchored', async () => {
    const p = proofOf(2);
    expect(await verifyReceiptOnChain(p, chain(V.trees[3]?.root as Hex), ANCHOR)).toBe(false);
    expect(await verifyReceiptOnChain(p, chain(null), ANCHOR)).toBe(false);
  });

  test('a changed field, a foreign leaf or path, a zero root, another chain or a pending proof throws', () => {
    const p = proofOf(1);
    if (p.hour === null) throw new Error('unreachable');
    const cases: ReceiptProof[] = [
      { ...p, receipt: { ...p.receipt, amountIn: '1' } },
      { ...p, leaf: V.leaves[2]?.leaf as Hex },
      { ...p, proof: V.trees[4]?.proofs[2] as Hex[] },
      { ...p, root: `0x${'0'.repeat(64)}` },
      { ...p, version: 'kestrel.receipt.v2' },
      { ...p, orderId: V.leaves[2]?.fields.orderId as string },
      { orderId: p.orderId, status: 'pending', chainId: 4663, anchor: null, hour: null, anchored: false },
    ];
    for (const c of cases) expect(() => verifyReceiptProof(c)).toThrow();
    expect(() => verifyReceiptProof(p, { chainId: 46630 })).toThrow('another chain');
  });
});

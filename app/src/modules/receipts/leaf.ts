import { concatHex, encodeAbiParameters, type Hex, keccak256, toHex, zeroHash } from 'viem';

// The receipt leaf and the hourly tree (SECURITY.md "Receipt anchoring"). One leaf per landed order:
//
//   leaf = keccak256(keccak256(abi.encode(
//     bytes32 RECEIPT_LEAF_TAG,      keccak256("kestrel.receipt.v1")
//     uint256 chainId,               4663 on Robinhood Chain
//     bytes16 orderId,               the 32 hex digits after "ord_"
//     address payer,                 the order's buyer
//     uint8   payWith,               0 = USDG, 1 = ETH
//     uint256 amountIn,              into the Relay depository, in the pay unit (USDG micros or wei)
//     uint256 fee,                   the Kestrel fee, in the pay unit (total - amountIn)
//     bytes32 relayRequestId,        the Relay deposit id
//     bytes32 txHash,                the landed payment transaction (zero if none was recorded)
//     uint64  landedAt               unix seconds when the order landed
//   )))
//
// The tree is OpenZeppelin's StandardMerkleTree shape (SimpleMerkleTree over these leaf hashes): leaves sorted
// ascending, laid out as a complete binary tree in an array, each inner node = keccak256 of its two children sorted
// (a commutative pair), so a proof is checked by folding sorted pairs from the leaf up (MerkleProof.verify). A leaf is
// a hash of a 32-byte value and an inner node a hash of 64 bytes, and a verifier rebuilds the leaf from the receipt
// fields itself, so an inner node can never be passed off as a receipt. An hour with no leaves has the zero root.

export const RECEIPT_LEAF_VERSION = 'kestrel.receipt.v1';
export const RECEIPT_LEAF_TAG: Hex = keccak256(toHex(RECEIPT_LEAF_VERSION));
export const ZERO_ROOT: Hex = zeroHash;

export const RECEIPT_LEAF_ABI = [
  { type: 'bytes32', name: 'tag' },
  { type: 'uint256', name: 'chainId' },
  { type: 'bytes16', name: 'orderId' },
  { type: 'address', name: 'payer' },
  { type: 'uint8', name: 'payWith' },
  { type: 'uint256', name: 'amountIn' },
  { type: 'uint256', name: 'fee' },
  { type: 'bytes32', name: 'relayRequestId' },
  { type: 'bytes32', name: 'txHash' },
  { type: 'uint64', name: 'landedAt' },
] as const;

/** The receipt as sealed and as the proof endpoint returns it (amounts as decimal strings). */
export type ReceiptFields = {
  chainId: number;
  orderId: string;
  payer: string;
  payWith: 'USDG' | 'ETH';
  amountIn: string;
  fee: string;
  relayRequestId: string;
  txHash: string;
  landedAt: number;
};

const ORDER_ID = /^ord_[0-9a-f]{32}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const HEX32 = /^0x[0-9a-f]{64}$/;
const UINT = /^(0|[1-9]\d{0,77})$/;

/** Throws on any field that does not fit its ABI type (the seal refuses such a row instead of guessing). */
export function checkFields(f: ReceiptFields): void {
  const bad = (what: string) => {
    throw new Error(`receipt ${f.orderId}: bad ${what}`);
  };
  if (!Number.isSafeInteger(f.chainId) || f.chainId <= 0) bad('chainId');
  if (!ORDER_ID.test(f.orderId)) bad('orderId');
  if (!ADDRESS.test(f.payer)) bad('payer');
  if (f.payWith !== 'USDG' && f.payWith !== 'ETH') bad('payWith');
  if (!UINT.test(f.amountIn) || BigInt(f.amountIn) >= 2n ** 256n) bad('amountIn');
  if (!UINT.test(f.fee) || BigInt(f.fee) >= 2n ** 256n) bad('fee');
  if (!HEX32.test(f.relayRequestId)) bad('relayRequestId');
  if (!HEX32.test(f.txHash)) bad('txHash');
  if (!Number.isSafeInteger(f.landedAt) || f.landedAt < 0) bad('landedAt');
}

/** abi.encode of the leaf fields (the preimage of the inner hash). */
export function encodeReceipt(f: ReceiptFields): Hex {
  checkFields(f);
  return encodeAbiParameters(RECEIPT_LEAF_ABI, [
    RECEIPT_LEAF_TAG,
    BigInt(f.chainId),
    `0x${f.orderId.slice(4)}`,
    f.payer as Hex,
    f.payWith === 'USDG' ? 0 : 1,
    BigInt(f.amountIn),
    BigInt(f.fee),
    f.relayRequestId as Hex,
    f.txHash as Hex,
    BigInt(f.landedAt),
  ]);
}

/** The double-hashed leaf. */
export function receiptLeaf(f: ReceiptFields): Hex {
  return keccak256(keccak256(encodeReceipt(f)));
}

/** keccak256 of the two nodes sorted (commutative). */
export function nodeHash(a: Hex, b: Hex): Hex {
  const [x, y] = BigInt(a) <= BigInt(b) ? [a, b] : [b, a];
  return keccak256(concatHex([x, y]));
}

/** The tree as an array (root at 0, sorted leaves at the end), as OpenZeppelin's makeMerkleTree builds it. */
export function buildTree(leaves: readonly Hex[]): Hex[] {
  if (leaves.length === 0) return [];
  const sorted = leaves.map((l) => l.toLowerCase() as Hex).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  for (let i = 1; i < sorted.length; i++) if (sorted[i] === sorted[i - 1]) throw new Error('duplicate leaf');
  const tree = new Array<Hex>(2 * sorted.length - 1);
  for (const [i, leaf] of sorted.entries()) tree[tree.length - 1 - i] = leaf;
  for (let i = tree.length - 1 - sorted.length; i >= 0; i--)
    tree[i] = nodeHash(tree[2 * i + 1] as Hex, tree[2 * i + 2] as Hex);
  return tree;
}

/** The root of an hour's leaves; the zero root when there are none. Independent of the leaves' order. */
export function hourRoot(leaves: readonly Hex[]): Hex {
  return leaves.length === 0 ? ZERO_ROOT : (buildTree(leaves)[0] as Hex);
}

/** The sibling path of `leaf` from the bottom up. */
export function proofFor(leaves: readonly Hex[], leaf: Hex): Hex[] {
  const tree = buildTree(leaves);
  const want = leaf.toLowerCase();
  let i = tree.lastIndexOf(want as Hex);
  if (i < tree.length - leaves.length || i < 0) throw new Error('leaf not in this hour');
  const proof: Hex[] = [];
  while (i > 0) {
    proof.push(tree[i - (-1) ** (i % 2)] as Hex);
    i = Math.floor((i - 1) / 2);
  }
  return proof;
}

/** Folds the proof from the leaf up. */
export function processProof(leaf: Hex, proof: readonly Hex[]): Hex {
  return proof.reduce<Hex>((acc, p) => nodeHash(acc, p), leaf.toLowerCase() as Hex);
}

/** True when the receipt (its fields, hashed here) is in the tree with this root. */
export function verifyReceipt(f: ReceiptFields, proof: readonly Hex[], root: Hex): boolean {
  if (BigInt(root) === 0n) return false;
  return processProof(receiptLeaf(f), proof) === root.toLowerCase();
}

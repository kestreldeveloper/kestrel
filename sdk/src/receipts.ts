import { type Address, concatHex, encodeAbiParameters, type Hex, keccak256, toHex } from 'viem';

// Check a Kestrel receipt yourself (SECURITY.md "Receipt anchoring"). GET /v1/receipts/{orderId}/proof returns the
// receipt fields, its leaf, the sibling path and the hour; ReceiptAnchor on Robinhood Chain holds each hour's root.
// The leaf is rebuilt here from the fields (never taken from the API), the path is folded with sorted pairs
// (OpenZeppelin MerkleProof), and the result must equal ReceiptAnchor.rootOf(hour), read from the chain at the
// ReceiptAnchor address you hold (README deployments table), not the one in the response.
//
//   leaf = keccak256(keccak256(abi.encode(bytes32 keccak256("kestrel.receipt.v1"), uint256 chainId,
//          bytes16 orderId (32 hex after "ord_"), address payer, uint8 payWith (0 USDG, 1 ETH), uint256 amountIn,
//          uint256 fee, bytes32 relayRequestId, bytes32 txHash (zero if none), uint64 landedAt)))

export const RECEIPT_LEAF_VERSION = 'kestrel.receipt.v1';
export const RECEIPT_LEAF_TAG: Hex = keccak256(toHex(RECEIPT_LEAF_VERSION));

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

export type ReceiptProof =
  | {
      orderId: string;
      status: 'pending';
      chainId: number;
      anchor: string | null;
      hour: null;
      anchored: false;
    }
  | {
      orderId: string;
      status: 'sealed' | 'anchored' | 'mismatch';
      chainId: number;
      anchor: string | null;
      version: string;
      hour: number;
      hourStart: string;
      receipt: ReceiptFields;
      leaf: Hex;
      proof: Hex[];
      root: Hex;
      leafCount: number;
      anchored: boolean;
      anchorTx: string | null;
    };

const ORDER_ID = /^ord_[0-9a-f]{32}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const HEX32 = /^0x[0-9a-f]{64}$/;
const UINT = /^(0|[1-9]\d{0,77})$/;

/** Throws on any field that does not fit its ABI type (lower-case hex only, decimal amounts, whole seconds). */
export function checkReceiptFields(f: ReceiptFields): void {
  const bad = (what: string) => {
    throw new Error(`receipt: bad ${what}`);
  };
  if (!Number.isSafeInteger(f.chainId) || f.chainId <= 0) bad('chainId');
  if (typeof f.orderId !== 'string' || !ORDER_ID.test(f.orderId)) bad('orderId');
  if (typeof f.payer !== 'string' || !ADDRESS.test(f.payer)) bad('payer');
  if (f.payWith !== 'USDG' && f.payWith !== 'ETH') bad('payWith');
  for (const k of ['amountIn', 'fee'] as const)
    if (typeof f[k] !== 'string' || !UINT.test(f[k]) || BigInt(f[k]) >= 2n ** 256n) bad(k);
  for (const k of ['relayRequestId', 'txHash'] as const)
    if (typeof f[k] !== 'string' || !HEX32.test(f[k])) bad(k);
  if (!Number.isSafeInteger(f.landedAt) || f.landedAt < 0 || f.landedAt >= 2 ** 53) bad('landedAt');
}

/** The double-hashed leaf of a receipt. */
export function receiptLeaf(f: ReceiptFields): Hex {
  checkReceiptFields(f);
  const enc = encodeAbiParameters(
    [
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'bytes16' },
      { type: 'address' },
      { type: 'uint8' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'bytes32' },
      { type: 'bytes32' },
      { type: 'uint64' },
    ],
    [
      RECEIPT_LEAF_TAG,
      BigInt(f.chainId),
      `0x${f.orderId.slice(4)}`,
      f.payer as Address,
      f.payWith === 'USDG' ? 0 : 1,
      BigInt(f.amountIn),
      BigInt(f.fee),
      f.relayRequestId as Hex,
      f.txHash as Hex,
      BigInt(f.landedAt),
    ],
  );
  return keccak256(keccak256(enc));
}

/** Folds the sibling path from the leaf up, hashing each pair sorted (OpenZeppelin MerkleProof.processProof). */
export function processReceiptProof(leaf: Hex, proof: readonly Hex[]): Hex {
  let acc = leaf.toLowerCase() as Hex;
  for (const p of proof) {
    const q = p.toLowerCase() as Hex;
    acc = keccak256(BigInt(acc) <= BigInt(q) ? concatHex([acc, q]) : concatHex([q, acc]));
  }
  return acc;
}

/**
 * Checks a proof response on its own: the leaf rebuilt from `receipt` equals `leaf`, and the path folds to `root`.
 * Says nothing about the chain: use verifyReceiptOnChain for that. Returns the rebuilt leaf.
 */
export function verifyReceiptProof(p: ReceiptProof, expect?: { orderId?: string; chainId?: number }): Hex {
  if (p.hour === null) throw new Error('receipt not sealed yet (status pending)');
  if (p.version !== RECEIPT_LEAF_VERSION) throw new Error(`unknown receipt version ${p.version}`);
  if (expect?.orderId !== undefined && p.receipt.orderId !== expect.orderId)
    throw new Error('receipt is for another order');
  if (p.receipt.orderId !== p.orderId) throw new Error('receipt is for another order');
  if (expect?.chainId !== undefined && p.receipt.chainId !== expect.chainId)
    throw new Error('receipt is for another chain');
  if (!Number.isSafeInteger(p.hour) || p.hour < 0) throw new Error('bad hour');
  const leaf = receiptLeaf(p.receipt);
  if (leaf !== p.leaf.toLowerCase()) throw new Error('leaf is not the hash of the receipt');
  if (BigInt(p.root) === 0n) throw new Error('zero root proves nothing');
  if (processReceiptProof(leaf, p.proof) !== p.root.toLowerCase())
    throw new Error('proof does not reach the root');
  return leaf;
}

const receiptAnchorReadAbi = [
  {
    type: 'function',
    name: 'rootOf',
    stateMutability: 'view',
    inputs: [{ name: 'hourIndex', type: 'uint64' }],
    outputs: [{ name: 'root', type: 'bytes32' }],
  },
  {
    type: 'function',
    name: 'isAnchored',
    stateMutability: 'view',
    inputs: [{ name: 'hourIndex', type: 'uint64' }],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

/** The one call verifyReceiptOnChain needs: a viem PublicClient fits. */
export type ReceiptChainReader = {
  readContract(args: {
    address: Address;
    abi: typeof receiptAnchorReadAbi;
    functionName: 'rootOf' | 'isAnchored';
    args: readonly [bigint];
    blockTag?: 'latest' | 'safe' | 'finalized';
  }): Promise<unknown>;
};

/**
 * True when the receipt is in the root ReceiptAnchor holds for its hour, read at `blockTag` (default 'safe': the
 * server also counts an hour anchored only once the safe block holds it). `anchor` is the ReceiptAnchor address you
 * hold. Pass `orderId`, the order you asked about: without it a valid receipt of another order also passes. Throws when
 * the response is malformed or for another order; false when the chain does not (yet) hold this root.
 */
export async function verifyReceiptOnChain(
  p: ReceiptProof,
  client: ReceiptChainReader,
  anchor: Address,
  opts: { orderId?: string; chainId?: number; blockTag?: 'latest' | 'safe' | 'finalized' } = {},
): Promise<boolean> {
  verifyReceiptProof(p, { orderId: opts.orderId, chainId: opts.chainId });
  if (p.hour === null) return false;
  const blockTag = opts.blockTag ?? 'safe';
  const hour = BigInt(p.hour);
  const anchored = await client.readContract({
    address: anchor,
    abi: receiptAnchorReadAbi,
    functionName: 'isAnchored',
    args: [hour],
    blockTag,
  });
  if (anchored !== true) return false;
  const root = (await client.readContract({
    address: anchor,
    abi: receiptAnchorReadAbi,
    functionName: 'rootOf',
    args: [hour],
    blockTag,
  })) as Hex;
  return root.toLowerCase() === p.root.toLowerCase();
}

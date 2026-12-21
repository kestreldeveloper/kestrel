import type { Hono } from 'hono';
import type { Hex } from 'viem';
import { config } from '../../config';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { receiptProofLimit } from '../../lib/ratelimit';
import { getOrder } from '../orders/repository';
import { proofFor, RECEIPT_LEAF_VERSION, type ReceiptFields } from './leaf';
import { getHour, getLeaf, HOUR_SEC, leavesOf } from './store';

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
      /** sealed: in an hour not on chain yet; anchored: the chain holds `root` for `hour`; mismatch: it holds another. */
      status: 'sealed' | 'anchored' | 'mismatch';
      chainId: number;
      anchor: string | null;
      version: string;
      /** The ReceiptAnchor hour index (unix seconds / 3600) the receipt was sealed into. */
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

/** The proof of one order's receipt, or null when the order is unknown or has not landed. */
export async function receiptProof(orderId: string): Promise<ReceiptProof | null> {
  if (!/^ord_[0-9a-f]{32}$/.test(orderId)) return null;
  const anchor = config.RECEIPT_ANCHOR_ADDRESS ? config.RECEIPT_ANCHOR_ADDRESS.toLowerCase() : null;
  const leaf = await getLeaf(orderId);
  if (!leaf) {
    const order = await getOrder(orderId);
    if (!order?.landedAt) return null;
    return { orderId, status: 'pending', chainId: config.CHAIN_ID, anchor, hour: null, anchored: false };
  }
  const hour = await getHour(leaf.hour);
  if (!hour) throw new Error(`receipt ${orderId}: hour ${leaf.hour} has no row`);
  const leaves = (await leavesOf(leaf.hour)).map((l) => l.leaf as Hex);
  return {
    orderId,
    status: hour.status,
    chainId: config.CHAIN_ID,
    anchor,
    version: RECEIPT_LEAF_VERSION,
    hour: leaf.hour,
    hourStart: new Date(leaf.hour * HOUR_SEC * 1000).toISOString(),
    receipt: leaf.fields,
    leaf: leaf.leaf as Hex,
    proof: proofFor(leaves, leaf.leaf as Hex),
    root: hour.root as Hex,
    leafCount: hour.leafCount,
    anchored: hour.status === 'anchored',
    anchorTx: hour.status === 'anchored' ? hour.txHash : null,
  };
}

/** GET /v1/receipts/{orderId}/proof: public, like GET /v1/checkout/{id} (order ids are 128-bit random). */
export function receiptRoutes(app: Hono<Env>): void {
  app.get('/v1/receipts/:orderId/proof', async (c) => {
    await receiptProofLimit(c);
    c.header('cache-control', 'no-store');
    const p = await receiptProof(c.req.param('orderId'));
    if (!p) throw new AppError('NOT_FOUND', 'No receipt: the order is unknown or has not landed.');
    return c.json(p);
  });
}

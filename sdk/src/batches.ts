// Bulk card batches: upload CSV text or rows for an organization, read the per-row report, and check the ONE payment
// (every deposit against its row, the summed fee) before anything is signed. Uses an org API key with batches:write.
import { type Allowed, amountFromWire, callsFromWire, type DecodedBatch, decodeBulkBatch } from './decode';

export { BULK_MAX_ROWS, type BulkExpect, type BulkRow, decodeBulkBatch } from './decode';

export type BatchRowInput = {
  product: string;
  /** USD, at most 2 decimals, e.g. "25" or "40.50". */
  amount: string | number;
  recipient_email: string;
  memo?: string;
  cost_center?: string;
  /** 2-letter country code or GLOBAL; defaults to the product's region. */
  region?: string;
};

export type BatchStatus =
  | 'building'
  | 'awaiting_approval'
  | 'awaiting_payment'
  | 'paid'
  | 'delivering'
  | 'completed'
  | 'partial'
  | 'failed';

export type BatchView = {
  batchId: string;
  status: BatchStatus;
  rows: number;
  ok: number;
  failed: number;
  totalUsd: string;
  totalMicros: string;
  csvHash: string;
  approvalRequestId: string | null;
  payer: string | null;
  payTxHash: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type BatchUpload = {
  batch: BatchView;
  /** One entry per data row: ok, or a plain reason to fix before ordering. */
  report: { row: number; ok: boolean; reason: string | null }[];
};

export type BatchPayment = {
  batchId: string;
  payer: string;
  lockedUntil: number;
  batchHash: string;
  calls: { to: `0x${string}`; data: `0x${string}`; value: string }[];
  total: string;
  fee: string;
  cardMicros: string;
  rows: {
    row: number;
    orderId: string;
    productId: string;
    amountMicros: string;
    depositId: `0x${string}`;
    amountIn: string;
    kestrelFeeMicros: string;
    providerFeeMicros: string;
  }[];
};

export type CreateBatchOptions = {
  baseUrl: string;
  /** An org API key (kst_...) with the batches:write scope. */
  apiKey: string;
  orgId: string;
  /** CSV text (header: product,amount,recipient_email[,memo,cost_center,region]) or rows. */
  csv?: string;
  rows?: BatchRowInput[];
  /** Makes a retried upload return the first answer. */
  idempotencyKey?: string;
  fetch?: typeof fetch;
};

export class KestrelBatchError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'KestrelBatchError';
  }
}

/** Uploads a bulk batch and returns it with the report per row (rows that fail say why). */
export async function createBatch(o: CreateBatchOptions): Promise<BatchUpload> {
  if ((o.csv === undefined) === (o.rows === undefined)) throw new Error('Pass either csv or rows.');
  const f = o.fetch ?? fetch;
  const res = await f(`${o.baseUrl.replace(/\/+$/, '')}/v1/orgs/${encodeURIComponent(o.orgId)}/batches`, {
    method: 'POST',
    headers: {
      'content-type': o.csv !== undefined ? 'text/csv' : 'application/json',
      authorization: `Bearer ${o.apiKey}`,
      ...(o.idempotencyKey ? { 'idempotency-key': o.idempotencyKey } : {}),
    },
    body: o.csv !== undefined ? o.csv : JSON.stringify({ rows: o.rows }),
  });
  const json = (await res.json().catch(() => null)) as
    | (BatchUpload & { error?: { code?: string; message?: string } })
    | null;
  if (!res.ok || !json)
    throw new KestrelBatchError(
      res.status,
      json?.error?.code ?? 'HTTP',
      json?.error?.message ?? res.statusText,
    );
  return json;
}

/**
 * Checks a batch payment before it is signed: each deposit must be for its row (deposit id and amount), the fee
 * must be the summed fee, and the total must not exceed what was shown. Throws DecodeRefused otherwise.
 */
export function verifyBatchPayment(p: BatchPayment, allowed: Allowed): DecodedBatch {
  return decodeBulkBatch(callsFromWire(p.calls), allowed, amountFromWire(p.total, 'the total shown'), {
    rows: p.rows.map((r) => ({ depositId: r.depositId, amount: amountFromWire(r.amountIn, 'a row amount') })),
    fee: amountFromWire(p.fee, 'the fee'),
  });
}

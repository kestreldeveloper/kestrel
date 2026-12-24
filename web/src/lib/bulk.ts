import { config } from '../config';
import { type ApiCall, ApiError, type Product } from './api';
import { type Allowed, amountFromWire, type DecodedBatch, DecodeRefused, decodeBulkBatch } from './decode';
import { payRefusal, supportsAtomic, toCalls } from './pay';
import { readEntry } from './payJournal';
import { knownHashes, PayStopped, seedFor, sendBatch, sendOneByOne, startedPayment } from './paySend';
import type { OrderSeen } from './unfinished';

// Bulk order (org console): CSV upload, per-row report, approval, ONE payment for the whole batch, live status and
// the report download. The org id and the bearer token (an org API key kst_... or a session token) stay in memory.

export type Org = { orgId: string; token: string };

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
  approvalRequestId: string | null;
  payTxHash: string | null;
  createdAt: string;
  completedAt: string | null;
};

export type RowReport = { row: number; ok: boolean; reason: string | null };

export type RowView = {
  row: number;
  productId: string | null;
  amountUsd: string;
  region: string | null;
  ok: boolean;
  reason: string | null;
  status: string;
  /** The row's order, which has its own order page; null before the payment is built. */
  orderId?: string | null;
  /** The status of the row's order; null before the payment is built. */
  orderStatus?: string | null;
  last4: string | null;
  supportId: string | null;
};

export type BatchPayment = {
  batchId: string;
  payer: string;
  lockedUntil: number;
  calls: ApiCall[];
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

export type ApprovalAnswer =
  | { decision: 'allow'; batch: BatchView }
  | {
      decision: 'needs_approval';
      batch: BatchView;
      approvalRequestId: string;
      threshold: number;
      expiresAt: string;
    };

async function orgRequest<T>(org: Org, path: string, init: RequestInit & { csv?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${config.apiUrl}/v1/orgs/${encodeURIComponent(org.orgId)}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${org.token}`,
        ...(init.body ? { 'content-type': init.csv ? 'text/csv' : 'application/json' } : {}),
      },
    });
  } catch {
    throw new ApiError(
      'The Kestrel API cannot be reached. Check your connection and try again.',
      0,
      'OFFLINE',
    );
  }
  if (path.endsWith('.csv') && res.ok) return (await res.text()) as T;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(err?.message ?? `Request failed (${res.status}).`, res.status, err?.code);
  }
  return body as T;
}

export const bulkApi = {
  upload: (org: Org, csv: string) =>
    orgRequest<{ batch: BatchView; report: RowReport[] }>(org, '/batches', {
      method: 'POST',
      body: csv,
      csv: true,
    }),
  list: (org: Org) => orgRequest<{ batches: BatchView[] }>(org, '/batches?limit=20'),
  get: (org: Org, id: string) =>
    orgRequest<{ batch: BatchView; rows: RowView[]; payment: BatchPayment | null }>(
      org,
      `/batches/${encodeURIComponent(id)}`,
    ),
  approval: (org: Org, id: string) =>
    orgRequest<ApprovalAnswer>(org, `/batches/${encodeURIComponent(id)}/approval`, {
      method: 'POST',
      body: '{}',
    }),
  pay: (org: Org, id: string, buyer: string, atomic: boolean) =>
    orgRequest<BatchPayment>(org, `/batches/${encodeURIComponent(id)}/pay`, {
      method: 'POST',
      body: JSON.stringify({ buyer, atomic }),
    }),
  submitted: (org: Org, id: string, txHash: string, feeTxHash?: string) =>
    orgRequest<unknown>(org, `/batches/${encodeURIComponent(id)}/submitted`, {
      method: 'POST',
      body: JSON.stringify(feeTxHash ? { txHash, feeTxHash } : { txHash }),
    }),
  report: (org: Org, id: string) => orgRequest<string>(org, `/batches/${encodeURIComponent(id)}/report.csv`),
};

const PAID_BATCH: ReadonlySet<BatchStatus> = new Set(['paid', 'delivering', 'completed', 'partial']);
const UNPAID_ORDER: ReadonlySet<string> = new Set(['quoted', 'built', 'expired']);

/**
 * What the server knows of a batch's payment, from the batch and its orders. A failed batch is one whose orders all
 * closed unpaid, or one that was paid and refunded: the orders tell them apart.
 */
export function batchSeen(batch: BatchView, rows: RowView[]): OrderSeen {
  const orders = rows.map((r) => r.orderStatus).filter((s): s is string => !!s);
  if (PAID_BATCH.has(batch.status) || orders.some((s) => !UNPAID_ORDER.has(s))) return 'seen';
  if (batch.status === 'failed' || (orders.length > 0 && orders.every((s) => s === 'expired'))) return 'closed';
  return 'open';
}

/** The decode check this site runs on a bulk payment: every deposit against its row, the fee against the sum. */
export function verifyBulk(p: BatchPayment, allowed: Allowed): DecodedBatch {
  const refused = payRefusal({ feeSafe: allowed.feeSafe });
  if (refused) throw new DecodeRefused(refused);
  // every amount parses strictly (SDK-01, L-5): a negative, hex or padded string is a refusal, never a number
  return decodeBulkBatch(toCalls(p.calls), allowed, amountFromWire(p.total, 'the total shown'), {
    rows: p.rows.map((r) => ({ depositId: r.depositId, amount: amountFromWire(r.amountIn, 'a row amount') })),
    fee: amountFromWire(p.fee, 'the fee'),
  });
}

/** Row labels for the decoded lines: approvals, then "Deposit for row N", then the summed fee. */
export function bulkLineLabels(d: DecodedBatch, p: BatchPayment): string[] {
  let n = 0;
  return d.lines.map((l) => {
    if (l.kind === 'approve') return 'Approve the Relay depository to take';
    if (l.kind === 'deposit') {
      const row = p.rows[n++];
      return `Deposit to Relay for row ${row?.row ?? n}`;
    }
    return `Kestrel fee for all ${p.rows.length} cards to the fee Safe`;
  });
}

export const BATCH_TAKEN =
  'This batch already has a payment or has closed, so your wallet was not asked. Do not pay for it again.';

type BulkSent = { txHash: `0x${string}`; feeTxHash?: `0x${string}` };

/** The hashes of a batch payment the server can be told so far; null while there is no payment hash. */
export function bulkHashes(batchId: string): BulkSent | null {
  const [txHash, feeTxHash] = knownHashes(readEntry(batchId));
  return txHash ? { txHash, ...(feeTxHash ? { feeTxHash } : {}) } : null;
}

/**
 * Sends the bulk payment: one atomic wallet batch (decoded again on the exact calls first). A wallet without batching
 * may pay a 1-row batch one call at a time; the server refuses several rows to such a wallet before this point.
 * Returns the hash to report, and the fee transaction for the one-by-one path. Called again for the same batch, it
 * goes on where the journal says it stopped and never asks twice for a call that was sent or may have been.
 */
export async function sendBulk(opts: {
  account: `0x${string}`;
  chainId: number;
  payment: BatchPayment;
  allowed: Allowed;
  atomic: boolean;
  onStep: (s: string) => void;
  /** Called each time one more hash is known. */
  onHashes?: (sent: BulkSent) => void;
}): Promise<BulkSent> {
  const check = () => verifyBulk(opts.payment, opts.allowed);
  const decoded = check();
  const calls = toCalls(opts.payment.calls);
  const id = opts.payment.batchId;
  const ref = { id, kind: 'bulk' as const };
  if (readEntry(id)?.settled) throw new PayStopped(BATCH_TAKEN, 'unknown');
  const started = startedPayment(id);
  if (!started && Date.now() > opts.payment.lockedUntil)
    throw new Error('The price lock ended before signing. Nothing was sent.');
  const onSent = () => {
    const sent = bulkHashes(id);
    if (sent) opts.onHashes?.(sent);
  };
  if (started ? started.mode === 'batch' : opts.atomic) {
    const seed = seedFor(ref, { ...opts, mode: 'batch', calls, kinds: ['batch'] });
    const hashes = await sendBatch({ seed, calls, check: () => void check(), onStep: opts.onStep, onSent });
    const last = hashes.at(-1);
    if (!last || hashes.length !== 1)
      throw new PayStopped(
        'The wallet did not send the payment as one transaction. Do not pay again; contact support with the batch id.',
        'unknown',
      );
    return { txHash: last };
  }
  if (opts.payment.rows.length !== 1) throw new Error('This wallet cannot pay several cards in one batch.');
  const seed = seedFor(ref, { ...opts, mode: 'single', calls, kinds: decoded.lines.map((l) => l.kind) });
  const hashes = await sendOneByOne({
    seed,
    calls,
    check: (_i, sent) => {
      check();
      if (!sent && Date.now() > opts.payment.lockedUntil)
        throw new Error('The price lock ended. No payment was sent, and nothing more will be asked.');
    },
    onStep: opts.onStep,
    onSent,
  });
  const at = (kind: string) => hashes[decoded.lines.findIndex((l) => l.kind === kind)];
  const deposit = at('deposit');
  if (!deposit) throw new Error('No deposit transaction was sent.');
  return { txHash: deposit, feeTxHash: at('fee') };
}

export { supportsAtomic };

export const STATUS_TEXT: Record<BatchStatus, string> = {
  building: 'Checked, not yet sent for approval',
  awaiting_approval: 'Waiting for approvers',
  awaiting_payment: 'Waiting for the payment',
  paid: 'Paid, cards being bought',
  delivering: 'Cards in progress',
  completed: 'Every card delivered',
  partial: 'Finished, some cards failed',
  failed: 'Finished, no card delivered',
};

export const ROW_TEXT: Record<string, string> = {
  invalid: 'Fix and re-upload',
  ready: 'Ready',
  awaiting_payment: 'Waiting for payment',
  paid: 'Paid',
  delivering: 'On its way',
  delivered: 'Delivered',
  review: 'Being checked by support',
  failed: 'Failed',
};

/** The card exists with a zero balance: its own second payment has not loaded it. */
export const notLoaded = (r: RowView) => r.status === 'delivering' && r.orderStatus === 'issued';

/** What a row's status cell says; a card without its balance reads as in the workspace's order list. */
export const rowText = (r: RowView): string =>
  notLoaded(r) ? 'Issued, not loaded' : (ROW_TEXT[r.status] ?? r.status);

/** The example file: cards that are on offer, with amounts they take. */
export function sampleCsv(products: Product[]): string {
  const row = (i: number, id: string, amount: number, rest: string) => {
    const p = products[i] ?? products[0];
    const usd = p
      ? Math.min(Math.max(amount, Number(p.minUsdMicros) / 1e6), Number(p.maxUsdMicros) / 1e6)
      : amount;
    return `${p?.id ?? id},${usd.toFixed(2)},${rest}\r\n`;
  };
  return (
    'product,amount,recipient_email,memo,cost_center,region\r\n' +
    row(0, 'visa_online', 50, 'ana@example.com,Thank you,ops,') +
    row(1, 'mastercard_online', 25.5, 'ben@example.com,,ops,')
  );
}

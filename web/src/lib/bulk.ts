import { sendCalls, sendTransaction, waitForCallsStatus, waitForTransactionReceipt } from 'wagmi/actions';
import { config } from '../config';
import { type ApiCall, ApiError } from './api';
import { type Allowed, amountFromWire, type DecodedBatch, decodeBulkBatch } from './decode';
import { supportsAtomic, toCalls } from './pay';
import { wagmiConfig } from './wagmi';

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
    depositId: `0x${string}`;
    amountIn: string;
    kestrelFeeMicros: string;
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

/** The decode check this site runs on a bulk payment: every deposit against its row, the fee against the sum. */
export function verifyBulk(p: BatchPayment, allowed: Allowed): DecodedBatch {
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

/**
 * Sends the bulk payment: one atomic wallet batch (decoded again on the exact calls first). A wallet without batching
 * may pay a 1-row batch one call at a time; the server refuses several rows to such a wallet before this point.
 * Returns the hash to report, and the fee transaction for the one-by-one path.
 */
export async function sendBulk(opts: {
  account: `0x${string}`;
  chainId: number;
  payment: BatchPayment;
  allowed: Allowed;
  atomic: boolean;
  onStep: (s: string) => void;
}): Promise<{ txHash: `0x${string}`; feeTxHash?: `0x${string}` }> {
  const check = () => verifyBulk(opts.payment, opts.allowed);
  const decoded = check();
  const calls = toCalls(opts.payment.calls);
  if (Date.now() > opts.payment.lockedUntil)
    throw new Error('The price lock ended before signing. Build the payment again.');
  if (opts.atomic) {
    check();
    opts.onStep('Confirm the one batch in your wallet');
    const { id } = await sendCalls(wagmiConfig, {
      account: opts.account,
      chainId: opts.chainId as never,
      calls: calls.map((c) => ({ to: c.to, data: c.data, value: c.value })),
      forceAtomic: true,
    });
    opts.onStep('Waiting for Robinhood Chain to include the batch');
    const status = await waitForCallsStatus(wagmiConfig, { id });
    if (status.status !== 'success') throw new Error('The wallet reports the batch did not go through.');
    const hashes = [...new Set((status.receipts ?? []).map((r) => r.transactionHash))];
    const last = hashes.at(-1);
    if (!last || hashes.length !== 1)
      throw new Error(
        'The wallet did not send the payment as one transaction. Contact support with the batch id.',
      );
    return { txHash: last };
  }
  if (opts.payment.rows.length !== 1) throw new Error('This wallet cannot pay several cards in one batch.');
  const hashes: `0x${string}`[] = [];
  for (const [i, c] of calls.entries()) {
    check();
    if (Date.now() > opts.payment.lockedUntil)
      throw new Error(
        `The price lock ended after ${i} of ${calls.length} transactions. Nothing more will be asked.`,
      );
    opts.onStep(`Confirm transaction ${i + 1} of ${calls.length} in your wallet`);
    const hash = await sendTransaction(wagmiConfig, {
      account: opts.account,
      chainId: opts.chainId as never,
      to: c.to,
      data: c.data,
      value: c.value,
    });
    hashes.push(hash);
    const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: opts.chainId as never });
    if (receipt.status !== 'success')
      throw new Error(`Transaction ${i + 1} reverted. Nothing after it was sent.`);
  }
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
  delivering: 'Cards on their way',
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

export const SAMPLE_CSV =
  'product,amount,recipient_email,memo,cost_center,region\r\n' +
  'visa-us-virtual,50,ana@example.com,Thank you,ops,US\r\n' +
  'mastercard-global-virtual,25.50,ben@example.com,,ops,\r\n';

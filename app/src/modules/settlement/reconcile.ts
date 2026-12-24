import { and, eq, gte, inArray, lt, or } from 'drizzle-orm';
import { type DbOrTx, getDb } from '../../db/client';
import {
  builtOps,
  cards,
  ledgerEntries,
  type OrderStatus,
  orders,
  paymentClaims,
  providerEvents,
  receipts,
  refunds,
} from '../../db/schema';
import { type AlertLevel, sendAlert } from '../../lib/alerts';
import { logger } from '../../lib/logger';
import { getRedis } from '../../lib/redis';
import { orderDeps, orderSettings } from '../orders/advance';
import { LATE_REASON } from '../orders/late';
import { sweepRelayRefunds } from '../orders/relay-refund';
import type { OrderRow } from '../orders/repository';
import { type CardProvider, type InvoiceState, orderInvoiceState } from '../provider';

// Daily reconciliation (spec section 6): Provider invoices vs the ledger vs CheckoutReceipt rows vs order states.
// Read-only except for one step that runs first: review orders a matched Relay refund can close are closed (the same
// strict match the worker uses). Everything else here only reads, builds a report, and alerts.
//
// Checks, for orders created or changed in the window (default: the last 25 hours, so daily runs overlap):
//   - the ledger postings an order's state needs exist, are balanced pairs of the right accounts, for the right amounts,
//     and no posting exists that the state does not allow;
//   - the Provider's invoice state agrees with the order state (paid and fulfilled orders have a paid invoice; built,
//     expired and refunded orders do not); when the Provider can list its paid invoices, each maps to exactly one order;
//   - CheckoutReceipt rows link to an order, for that order's amount in and fee, once per Relay request;
//   - refunds rows and cards rows agree with the order state;
// and, over the whole ledger, that no account drifts (debits equal credits, every entry pair balances, and each
// working account holds exactly what the orders in flight say it should). Non-terminal orders past their time in a
// state are listed as stuck, wherever they were created.

export type Mismatch = { kind: string; orderId?: string; detail?: Record<string, unknown> };
export type StuckOrder = {
  orderId: string;
  status: OrderStatus;
  since: string;
  ageSec: number;
  supportId: string | null;
  reviewReason: string | null;
};
export type ReconcileReport = {
  ok: boolean;
  window: { from: string; to: string };
  ranAt: string;
  counts: {
    orders: number;
    byStatus: Partial<Record<OrderStatus, number>>;
    ledgerRows: number;
    receipts: number;
    /** On-chain payment claims (payment_claims) of the orders in the window. */
    claims: number;
    invoicesChecked: number;
    ordersWithoutReceipt: number;
    relayRefundsClosed: number;
  };
  /** Net (debit minus credit, USD micros) per account over the whole ledger, as strings. */
  accounts: Record<string, string>;
  mismatches: Mismatch[];
  stuck: StuckOrder[];
  notes: string[];
};

/** Injectable settings and dependencies. */
export const reconcileSettings = {
  windowMs: 25 * 3600_000,
  /** A review older than this is listed as stuck (someone must act). */
  reviewStuckSec: 24 * 3600,
  /** Most Provider invoice reads per run (the Provider's rate budget is shared). */
  maxInvoiceChecks: 500,
  /** Treat a landed order without a CheckoutReceipt row as a mismatch (off until the receipt indexer runs). */
  requireReceipts: false,
  lastReportKey: 'kestrel:settlement:reconcile:last',
  lastReportTtlSec: 7 * 24 * 3600,
};

export const reconcileDeps: {
  provider: () => {
    invoiceState(id: string): Promise<InvoiceState>;
    /** Two-step Providers: a top-up payment's invoice (credited and paid both count as paid). */
    topupState?: CardProvider['topupState'];
    /** Optional: the Provider's paid invoice ids in a period (not every Provider offers this). */
    listPaidInvoices?: (from: Date, to: Date) => Promise<string[]>;
  };
  now: () => number;
  alert: (
    key: string,
    level: AlertLevel,
    message: string,
    details?: Record<string, unknown>,
  ) => Promise<boolean>;
  sweepRelayRefunds: () => Promise<{ checked: number; refunded: number }>;
} = {
  provider: () => orderDeps.provider(),
  now: () => orderDeps.now(),
  alert: sendAlert,
  sweepRelayRefunds,
};

const KIND_PAIRS: Record<string, { debit: string; credit: readonly string[] }> = {
  deposit: { debit: 'relay_in_flight', credit: ['buyer'] },
  fee: { debit: 'fee_safe', credit: ['buyer'] },
  bridge: { debit: 'provider_invoice', credit: ['relay_in_flight'] },
  refund: { debit: 'buyer', credit: ['refunds_paid'] },
  'relay-refund': { debit: 'buyer', credit: ['relay_in_flight', 'provider_invoice'] },
};
const ACCOUNTS = ['buyer', 'relay_in_flight', 'provider_invoice', 'fee_safe', 'refunds_paid'] as const;

type LedgerRow = typeof ledgerEntries.$inferSelect;
type Posting = { kind: string; debitAccount: string; creditAccount: string; usd: bigint };

/** Groups an order's ledger rows into postings; pairs that are not two balanced rows are reported. */
function postingsOf(orderId: string, rows: LedgerRow[], out: Mismatch[]): Map<string, Posting> {
  const byRef = new Map<string, LedgerRow[]>();
  for (const r of rows) byRef.set(r.entryRef, [...(byRef.get(r.entryRef) ?? []), r]);
  const result = new Map<string, Posting>();
  for (const [ref, pair] of byRef) {
    const [kind, refOrder] = ref.split(':');
    const d = pair.filter((r) => r.debit > 0n && r.credit === 0n);
    const c = pair.filter((r) => r.credit > 0n && r.debit === 0n);
    if (refOrder !== orderId || !kind || !KIND_PAIRS[kind]) {
      out.push({ kind: 'ledger_unknown_ref', orderId, detail: { ref } });
      continue;
    }
    if (pair.length !== 2 || d.length !== 1 || c.length !== 1 || d[0]?.debit !== c[0]?.credit) {
      out.push({ kind: 'ledger_unbalanced_pair', orderId, detail: { ref, rows: pair.length } });
      continue;
    }
    const rule = KIND_PAIRS[kind];
    const debitAccount = d[0]?.account ?? '';
    const creditAccount = c[0]?.account ?? '';
    if (debitAccount !== rule.debit || !rule.credit.includes(creditAccount)) {
      out.push({ kind: 'ledger_wrong_accounts', orderId, detail: { ref, debitAccount, creditAccount } });
      continue;
    }
    result.set(kind, { kind, debitAccount, creditAccount, usd: d[0]?.debit ?? 0n });
  }
  return result;
}

/** What each account should hold for one order, from the postings its state requires. */
function checkOrderLedger(o: OrderRow, rows: LedgerRow[], out: Mismatch[]): Record<string, bigint> {
  const p = postingsOf(o.id, rows, out);
  const dep = o.totalMicros - o.kestrelFeeMicros;
  const fee = o.kestrelFeeMicros;
  const has = (k: string) => p.has(k);
  const miss = (k: string) =>
    out.push({ kind: 'ledger_missing_posting', orderId: o.id, detail: { posting: k, status: o.status } });
  const extra = (k: string) =>
    out.push({ kind: 'ledger_unexpected_posting', orderId: o.id, detail: { posting: k, status: o.status } });
  const needDeposit = () => {
    if (!has('deposit')) miss('deposit');
    if (fee > 0n && !has('fee')) miss('fee');
  };
  const refundKinds = ['refund', 'relay-refund'].filter(has);
  switch (o.status) {
    case 'quoted':
    case 'built':
    case 'expired':
      for (const k of p.keys()) extra(k);
      break;
    case 'landed':
      needDeposit();
      for (const k of ['bridge', ...refundKinds]) if (has(k)) extra(k);
      break;
    case 'bridged':
    case 'paid':
    case 'fulfilled':
    case 'issued':
    case 'unfunded':
      needDeposit();
      if (!has('bridge')) miss('bridge');
      for (const k of refundKinds) extra(k);
      break;
    case 'review':
      // from built (nothing landed) a review has no postings; from landed or later it has the deposit and fee
      if (has('fee') && !has('deposit')) miss('deposit');
      // a payment made after the expiry is taken in with its deposit alone when its fee was not found (late.ts)
      if (has('deposit') && fee > 0n && !has('fee') && o.reviewReason !== LATE_REASON) miss('fee');
      if (has('bridge') && !has('deposit')) miss('deposit');
      for (const k of refundKinds) extra(k);
      break;
    case 'refunded':
      if (refundKinds.length !== 1)
        out.push({ kind: 'ledger_refund_count', orderId: o.id, detail: { refunds: refundKinds.length } });
      if (has('relay-refund') && !has('deposit')) miss('deposit');
      break;
  }
  const amount = (k: string, want: bigint[]) => {
    const got = p.get(k);
    if (got && !want.includes(got.usd))
      out.push({
        kind: 'ledger_amount_mismatch',
        orderId: o.id,
        detail: { posting: k, usd: got.usd.toString(), want: want.map(String) },
      });
  };
  amount('deposit', [dep]);
  amount('fee', [fee]);
  amount('bridge', [dep]);
  amount('relay-refund', [dep]);
  amount('refund', [dep + fee, dep]);
  // expected nets per account, built from the postings that are present and well formed
  const net: Record<string, bigint> = {};
  for (const post of p.values()) {
    net[post.debitAccount] = (net[post.debitAccount] ?? 0n) + post.usd;
    net[post.creditAccount] = (net[post.creditAccount] ?? 0n) - post.usd;
  }
  return net;
}

function expectedInvoice(o: OrderRow, state: InvoiceState): string | null {
  switch (o.status) {
    case 'paid':
    case 'fulfilled':
    case 'issued':
    case 'unfunded':
      return state === 'paid' ? null : 'invoice_not_paid';
    case 'built':
      return state === 'paid' ? 'invoice_paid_order_not_landed' : null;
    case 'expired':
      return state === 'paid' ? 'invoice_paid_order_expired' : null;
    case 'refunded':
      return state === 'paid' ? 'invoice_paid_order_refunded' : null;
    default:
      return null;
  }
}

function stuckSince(o: OrderRow): { since: Date; limitSec: number } | null {
  const s = orderSettings.stuckSec;
  switch (o.status) {
    case 'built':
      return { since: o.invoiceExpiresAt, limitSec: s };
    case 'landed':
      return o.landedAt ? { since: o.landedAt, limitSec: s } : null;
    case 'bridged':
      return o.bridgedAt ? { since: o.bridgedAt, limitSec: s } : null;
    case 'paid':
      return o.paidAt ? { since: o.paidAt, limitSec: s } : null;
    case 'review':
      return { since: o.updatedAt, limitSec: reconcileSettings.reviewStuckSec };
    default:
      return null;
  }
}

/** Runs the reconciliation once and returns the report. Alerts (critical) on any mismatch or stuck order. */
export async function runReconcile(
  opts: { from?: Date; to?: Date; alert?: boolean; closeRelayRefunds?: boolean } = {},
  db: DbOrTx = getDb(),
): Promise<ReconcileReport> {
  const nowMs = reconcileDeps.now();
  const to = opts.to ?? new Date(nowMs);
  const from = opts.from ?? new Date(to.getTime() - reconcileSettings.windowMs);
  if (!(from < to)) throw new Error('Reconciliation window: from must be before to.');
  const mismatches: Mismatch[] = [];
  const notes: string[] = [];

  let relayRefundsClosed = 0;
  if (opts.closeRelayRefunds !== false) {
    try {
      relayRefundsClosed = (await reconcileDeps.sweepRelayRefunds()).refunded;
    } catch (e) {
      notes.push(`Relay refund sweep did not run: ${(e as Error).message}`);
    }
  }

  // ---- orders in the window, their ledger rows, ops, cards, refunds, receipts
  const windowOrders = await db
    .select()
    .from(orders)
    .where(
      or(
        and(gte(orders.createdAt, from), lt(orders.createdAt, to)),
        and(gte(orders.updatedAt, from), lt(orders.updatedAt, to)),
      ),
    );
  const ids = windowOrders.map((o) => o.id);
  const inIds = <T>(col: T) => (ids.length ? inArray(col as never, ids) : undefined);
  const [ledgerRows, opRows, cardRows, refundRows] = ids.length
    ? await Promise.all([
        db.select().from(ledgerEntries).where(inIds(ledgerEntries.orderId)),
        db.select().from(builtOps).where(inIds(builtOps.orderId)),
        db.select().from(cards).where(inIds(cards.orderId)),
        db.select().from(refunds).where(inIds(refunds.orderId)),
      ])
    : [[], [], [], []];
  const byOrder = <R extends { orderId: string | null }>(rows: R[]) => {
    const m = new Map<string, R[]>();
    for (const r of rows) if (r.orderId) m.set(r.orderId, [...(m.get(r.orderId) ?? []), r]);
    return m;
  };
  const ledgerBy = byOrder(ledgerRows);
  const opsBy = byOrder(opRows);
  const cardsBy = byOrder(cardRows);
  const refundsBy = byOrder(refundRows);
  const byStatus: Partial<Record<OrderStatus, number>> = {};

  // r1b-money-08: every deposit: / fee: posting must rest on an on-chain log claimed by that order (a batch row's fee
  // on its batch's fee claim), and no claimed log may lack its posting.
  // (funding claims, MON-04, only mark a payer Transfer as used: no ledger posting rests on them)
  const claimRows = ids.length
    ? await db
        .select()
        .from(paymentClaims)
        .where(and(inArray(paymentClaims.orderId, ids), inArray(paymentClaims.kind, ['deposit', 'fee'])))
    : [];
  const batchIds = [...new Set(windowOrders.map((o) => o.batchId).filter((b): b is string => !!b))];
  const batchFees = batchIds.length
    ? await db
        .select()
        .from(paymentClaims)
        .where(and(inArray(paymentClaims.batchId, batchIds), eq(paymentClaims.kind, 'fee')))
    : [];
  const claimsBy = new Map<string, { deposit: number; fee: number }>();
  for (const c of claimRows) {
    const e = claimsBy.get(c.orderId as string) ?? { deposit: 0, fee: 0 };
    if (c.kind === 'deposit' || c.kind === 'fee') e[c.kind] += 1;
    claimsBy.set(c.orderId as string, e);
  }
  const batchHasFee = new Set(batchFees.map((c) => c.batchId));
  for (const o of windowOrders) {
    byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
    checkOrderLedger(o, ledgerBy.get(o.id) ?? [], mismatches);
    const refs = new Set((ledgerBy.get(o.id) ?? []).map((r) => r.entryRef.split(':')[0]));
    const got = claimsBy.get(o.id) ?? { deposit: 0, fee: 0 };
    const feeClaimed = got.fee > 0 || (!!o.batchId && batchHasFee.has(o.batchId));
    if (refs.has('deposit') && got.deposit === 0)
      mismatches.push({
        kind: 'ledger_posting_without_claim',
        orderId: o.id,
        detail: { posting: 'deposit' },
      });
    if (refs.has('fee') && !feeClaimed)
      mismatches.push({ kind: 'ledger_posting_without_claim', orderId: o.id, detail: { posting: 'fee' } });
    if (got.deposit > 1 || got.fee > 1)
      mismatches.push({ kind: 'claims_more_than_one', orderId: o.id, detail: { ...got } });
    if (got.deposit > 0 && !refs.has('deposit'))
      mismatches.push({ kind: 'claim_without_posting', orderId: o.id, detail: { claim: 'deposit' } });
    const rs = refundsBy.get(o.id) ?? [];
    if (o.status === 'refunded' && rs.length !== 1)
      mismatches.push({ kind: 'refunded_without_refund_row', orderId: o.id, detail: { rows: rs.length } });
    if (o.status !== 'refunded' && rs.length > 0)
      mismatches.push({ kind: 'refund_row_order_not_refunded', orderId: o.id, detail: { status: o.status } });
    const cs = cardsBy.get(o.id) ?? [];
    // a top-up payment puts money on its card order's card and never has a card of its own; a two-step card order
    // holds its card from issue on (issued, then fulfilled; `unfunded` is unused and only listed for the enum)
    const cardStates: OrderStatus[] = ['fulfilled', 'review', 'issued', 'unfunded'];
    if (o.leg === 'topup' && cs.length > 0) mismatches.push({ kind: 'card_on_topup_payment', orderId: o.id });
    if (o.leg !== 'topup' && ['fulfilled', 'issued', 'unfunded'].includes(o.status) && cs.length !== 1)
      mismatches.push({ kind: 'fulfilled_without_card', orderId: o.id });
    if (cs.length > 0 && !cardStates.includes(o.status))
      mismatches.push({ kind: 'card_order_not_fulfilled', orderId: o.id, detail: { status: o.status } });
  }

  // ---- Provider invoices
  const provider = reconcileDeps.provider();
  const toCheck = windowOrders.filter((o) =>
    ['paid', 'fulfilled', 'built', 'expired', 'refunded', 'issued', 'unfunded'].includes(o.status),
  );
  if (toCheck.length > reconcileSettings.maxInvoiceChecks)
    notes.push(
      `Checked ${reconcileSettings.maxInvoiceChecks} of ${toCheck.length} Provider invoices (rate budget).`,
    );
  let invoicesChecked = 0;
  for (const o of toCheck.slice(0, reconcileSettings.maxInvoiceChecks)) {
    let state: InvoiceState;
    try {
      state = await orderInvoiceState(provider, o);
    } catch {
      mismatches.push({ kind: 'invoice_unreadable', orderId: o.id, detail: { status: o.status } });
      continue;
    }
    invoicesChecked++;
    const kind = expectedInvoice(o, state);
    if (kind) mismatches.push({ kind, orderId: o.id, detail: { status: o.status, invoiceState: state } });
  }
  if (provider.listPaidInvoices) {
    try {
      const paid = await provider.listPaidInvoices(from, to);
      for (let i = 0; i < paid.length; i += 500) {
        const chunk = paid.slice(i, i + 500);
        const known = await db
          .select({ id: orders.id, inv: orders.providerInvoiceId })
          .from(orders)
          .where(inArray(orders.providerInvoiceId, chunk));
        const seen = new Map<string, number>();
        for (const k of known) seen.set(k.inv, (seen.get(k.inv) ?? 0) + 1);
        for (const inv of chunk)
          if ((seen.get(inv) ?? 0) !== 1)
            mismatches.push({
              kind: 'paid_invoice_not_one_order',
              detail: { invoiceId: inv, orders: seen.get(inv) ?? 0 },
            });
      }
    } catch (e) {
      mismatches.push({ kind: 'provider_listing_unreadable', detail: { why: (e as Error).message } });
    }
  } else notes.push('The Provider cannot list its paid invoices; invoices were checked per order only.');
  // Provider events about an invoice no order has (each paid invoice must map to an order)
  const events = await db
    .select({ id: providerEvents.id, inv: providerEvents.providerInvoiceId, orderId: providerEvents.orderId })
    .from(providerEvents)
    .where(and(gte(providerEvents.receivedAt, from), lt(providerEvents.receivedAt, to)));
  const evInvoices = [...new Set(events.filter((e) => e.inv && !e.orderId).map((e) => e.inv as string))];
  if (evInvoices.length) {
    const known = new Set(
      (
        await db
          .select({ inv: orders.providerInvoiceId })
          .from(orders)
          .where(inArray(orders.providerInvoiceId, evInvoices))
      ).map((r) => r.inv),
    );
    for (const inv of evInvoices)
      if (!known.has(inv))
        mismatches.push({ kind: 'provider_event_unknown_invoice', detail: { invoiceId: inv } });
  }

  // ---- CheckoutReceipt rows
  const receiptRows = await db
    .select()
    .from(receipts)
    .where(and(gte(receipts.ts, from), lt(receipts.ts, to)));
  const perRequest = new Map<string, number>();
  for (const r of receiptRows) perRequest.set(r.relayRequestId, (perRequest.get(r.relayRequestId) ?? 0) + 1);
  const ordersById = new Map(windowOrders.map((o) => [o.id, o]));
  for (const r of receiptRows) {
    const ref = { txHash: r.txHash, logIndex: r.logIndex };
    if ((perRequest.get(r.relayRequestId) ?? 0) > 1)
      mismatches.push({ kind: 'receipt_duplicate', orderId: r.orderId ?? undefined, detail: ref });
    if (!r.orderId) {
      mismatches.push({
        kind: 'receipt_without_order',
        detail: { ...ref, relayRequestId: r.relayRequestId },
      });
      continue;
    }
    const o =
      ordersById.get(r.orderId) ??
      (
        await db
          .select()
          .from(orders)
          .where(inArray(orders.id, [r.orderId]))
      )[0];
    if (!o) {
      mismatches.push({ kind: 'receipt_without_order', orderId: r.orderId, detail: ref });
      continue;
    }
    if (r.amountIn !== o.amountIn)
      mismatches.push({ kind: 'receipt_amount_mismatch', orderId: o.id, detail: ref });
    const ops =
      opsBy.get(o.id) ??
      (await db
        .select()
        .from(builtOps)
        .where(inArray(builtOps.orderId, [o.id])));
    if (!ops.some((op) => op.feeAmount === r.fee))
      mismatches.push({ kind: 'receipt_fee_mismatch', orderId: o.id, detail: ref });
    if (o.status === 'built' || o.status === 'expired')
      mismatches.push({
        kind: 'receipt_order_not_landed',
        orderId: o.id,
        detail: { ...ref, status: o.status },
      });
  }
  const withReceipt = new Set(receiptRows.map((r) => r.orderId).filter(Boolean));
  const landedStates: OrderStatus[] = ['landed', 'bridged', 'paid', 'fulfilled'];
  const withoutReceipt = windowOrders.filter(
    (o) => landedStates.includes(o.status) && !withReceipt.has(o.id),
  );
  if (reconcileSettings.requireReceipts)
    for (const o of withoutReceipt) mismatches.push({ kind: 'order_without_receipt', orderId: o.id });

  // ---- whole-ledger drift
  const allOrders = await db.select().from(orders);
  const allRows = await db.select().from(ledgerEntries);
  const allBy = byOrder(allRows);
  const expected: Record<string, bigint> = {};
  const scratch: Mismatch[] = [];
  for (const o of allOrders) {
    const net = checkOrderLedger(o, allBy.get(o.id) ?? [], scratch);
    for (const [acct, v] of Object.entries(net)) expected[acct] = (expected[acct] ?? 0n) + v;
  }
  const known = new Set(allOrders.map((o) => o.id));
  const orphans = allRows.filter((r) => !r.orderId || !known.has(r.orderId));
  if (orphans.length)
    mismatches.push({
      kind: 'ledger_orphan_rows',
      detail: { rows: orphans.length, ids: orphans.slice(0, 20).map((r) => String(r.id)) },
    });
  const actual: Record<string, bigint> = {};
  let debits = 0n;
  let credits = 0n;
  for (const r of allRows) {
    actual[r.account] = (actual[r.account] ?? 0n) + r.debit - r.credit;
    debits += r.debit;
    credits += r.credit;
  }
  if (debits !== credits)
    mismatches.push({
      kind: 'ledger_not_balanced',
      detail: { debits: debits.toString(), credits: credits.toString() },
    });
  for (const acct of new Set([...ACCOUNTS, ...Object.keys(actual), ...Object.keys(expected)])) {
    const a = actual[acct] ?? 0n;
    const e = expected[acct] ?? 0n;
    if (a !== e)
      mismatches.push({
        kind: 'ledger_account_drift',
        detail: { account: acct, actual: a.toString(), expected: e.toString() },
      });
  }
  // malformed postings outside the window still count as drift sources; name them once
  const outside = scratch.filter((m) => m.orderId && !ordersById.has(m.orderId));
  for (const m of outside) mismatches.push({ ...m, detail: { ...m.detail, outsideWindow: true } });

  // ---- stuck orders (every non-terminal order, wherever it was created)
  const stuck: StuckOrder[] = [];
  for (const o of allOrders) {
    const s = stuckSince(o);
    if (!s) continue;
    const ageSec = Math.floor((nowMs - s.since.getTime()) / 1000);
    if (ageSec > s.limitSec)
      stuck.push({
        orderId: o.id,
        status: o.status,
        since: s.since.toISOString(),
        ageSec,
        supportId: o.supportId,
        reviewReason: o.reviewReason,
      });
  }

  const report: ReconcileReport = {
    ok: mismatches.length === 0 && stuck.length === 0,
    window: { from: from.toISOString(), to: to.toISOString() },
    ranAt: new Date(nowMs).toISOString(),
    counts: {
      orders: windowOrders.length,
      byStatus,
      ledgerRows: ledgerRows.length,
      receipts: receiptRows.length,
      claims: claimRows.length,
      invoicesChecked,
      ordersWithoutReceipt: withoutReceipt.length,
      relayRefundsClosed,
    },
    accounts: Object.fromEntries(Object.entries(actual).map(([k, v]) => [k, v.toString()])),
    mismatches,
    stuck,
    notes,
  };

  try {
    await getRedis().set(
      reconcileSettings.lastReportKey,
      JSON.stringify(report),
      'EX',
      reconcileSettings.lastReportTtlSec,
    );
  } catch (e) {
    logger.warn({ err: (e as Error).message }, 'reconciliation report not stored');
  }
  if (opts.alert !== false) {
    const summary = {
      window: report.window,
      mismatches: mismatches.length,
      stuck: stuck.length,
      kinds: [...new Set(mismatches.map((m) => m.kind))].slice(0, 10),
      orders: [
        ...new Set([...mismatches.map((m) => m.orderId), ...stuck.map((s) => s.orderId)].filter(Boolean)),
      ].slice(0, 10),
    };
    if (!report.ok)
      await reconcileDeps.alert(
        `reconcile:${report.window.to.slice(0, 10)}`,
        'critical',
        'Daily reconciliation found mismatches or stuck orders.',
        summary,
      );
    // AlertLevel has no info level: a clean run is logged, not pushed.
    else logger.info({ ...summary, counts: report.counts }, 'daily reconciliation clean');
  }
  return report;
}

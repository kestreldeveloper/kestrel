import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import {
  builtOps,
  cards,
  ledgerEntries,
  type OrderStatus,
  orders,
  paymentClaims,
  receipts,
  refunds,
} from '../../db/schema';
import { type Env, jsonError, notFound } from '../../lib/http';
import { closeRedis, createRedis, getRedis } from '../../lib/redis';
import { openApiDocument } from '../api/openapi';
import { postLedger } from '../orders/repository';
import type { InvoiceState } from '../provider';
import { isSettlementJob, runSettlementJob, SETTLEMENT_JOBS, scheduleSettlementJobs } from './jobs';
import {
  costCenterCacheReset,
  csvCell,
  ledgerStatement,
  STATEMENT_COLUMNS,
  statementSettings,
  toCsv,
} from './ledger';
import { reconcileDeps, reconcileSettings, runReconcile } from './reconcile';
import { type LedgerAuthorize, mountLedgerRoutes, parseBound } from './routes';

const BUYER = '0x1111111111111111111111111111111111111111';
const DEP = 52_330_000n;
const FEE = 750_000n;
const NOW = Date.parse('2026-12-19T12:00:00Z');
const hex = (n: number) => n.toString(16).padStart(64, '0');

let seq = 0;
const invoices = new Map<string, InvoiceState>();
const alerts: { key: string; level: string; details?: Record<string, unknown> }[] = [];
let listing: ((from: Date, to: Date) => Promise<string[]>) | undefined;
const original = { ...reconcileDeps };

/** One order row in the given state, with the ledger postings that state needs (unless `postings` says otherwise). */
async function order(
  status: OrderStatus,
  o: {
    orgId?: string | null;
    at?: number;
    postings?: ('deposit' | 'fee' | 'bridge')[];
    invoice?: InvoiceState;
    landedAgoSec?: number;
    /** On-chain claims to seed; defaults to one per deposit/fee posting (what a real landing writes). */
    claims?: ('deposit' | 'fee')[];
  } = {},
): Promise<string> {
  seq++;
  const id = `ord_${seq.toString(16).padStart(32, '0')}`;
  const at = new Date(o.at ?? NOW - 3600_000);
  const landed = ['landed', 'bridged', 'paid', 'fulfilled'].includes(status);
  await getDb()
    .insert(orders)
    .values({
      id,
      orgId: o.orgId ?? null,
      status,
      payerAddress: BUYER,
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      providerFeeMicros: 2_250_000n,
      relayFeeMicros: 80_000n,
      kestrelFeeMicros: FEE,
      amountIn: DEP,
      total: DEP + FEE,
      totalMicros: DEP + FEE,
      maxTotalMicros: DEP + FEE + 2_000_000n,
      originChain: 4663,
      originAsset: 'USDG',
      relayRequestId: `0x${hex(seq)}`,
      providerInvoiceId: `inv_${seq}`,
      invoiceExpiresAt: new Date(at.getTime() + 30 * 60_000),
      lockedUntil: new Date(at.getTime() + 20 * 60_000),
      recipientEmailHash: `0x${hex(0)}`,
      landedAt: landed ? new Date(NOW - (o.landedAgoSec ?? 60) * 1000) : null,
      bridgedAt: ['bridged', 'paid', 'fulfilled'].includes(status) ? new Date(NOW - 30_000) : null,
      paidAt: ['paid', 'fulfilled'].includes(status) ? new Date(NOW - 20_000) : null,
      createdAt: at,
      updatedAt: at,
    });
  await getDb()
    .insert(builtOps)
    .values({
      orderId: id,
      hash: `0x${hex(seq + 1_000_000)}`,
      relayRequestId: `0x${hex(seq)}`,
      amountIn: DEP,
      depository: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
      feeRecipient: '0x00000000000000000000000000000000000fee05',
      feeAmount: FEE,
      calls: [],
      open: !['fulfilled', 'refunded', 'expired'].includes(status),
    });
  const want =
    o.postings ??
    (landed
      ? status === 'landed'
        ? (['deposit', 'fee'] as const)
        : (['deposit', 'fee', 'bridge'] as const)
      : []);
  const db = getDb();
  for (const p of want) {
    const pair =
      p === 'deposit'
        ? { debitAccount: 'relay_in_flight', creditAccount: 'buyer', usdMicros: DEP }
        : p === 'fee'
          ? { debitAccount: 'fee_safe', creditAccount: 'buyer', usdMicros: FEE }
          : { debitAccount: 'provider_invoice', creditAccount: 'relay_in_flight', usdMicros: DEP };
    await postLedger(db, {
      ref: `${p}:${id}`,
      orderId: id,
      orgId: o.orgId ?? null,
      ...pair,
      assetAmt: pair.usdMicros,
      asset: 'USDG',
    });
  }
  const claimKinds = o.claims ?? want.filter((p): p is 'deposit' | 'fee' => p !== 'bridge');
  for (const [i, kind] of claimKinds.entries())
    await db.insert(paymentClaims).values({
      chainId: 4663,
      txHash: `0x${hex(seq + 2_000_000)}`,
      logIndex: i,
      kind,
      orderId: id,
      amount: kind === 'deposit' ? DEP : FEE,
      asset: 'USDG',
      source: 'hint',
      block: 10n,
    });
  await db.execute(
    sql`UPDATE ledger_entries SET ts = ${at.toISOString()}::timestamptz WHERE order_id = ${id}`,
  );
  if (status === 'fulfilled')
    await db.insert(cards).values({
      orderId: id,
      providerCardId: `card_${seq}`,
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      status: 'delivered',
    });
  invoices.set(
    `inv_${seq}`,
    o.invoice ?? (['paid', 'fulfilled', 'bridged'].includes(status) ? 'paid' : 'open'),
  );
  return id;
}

beforeAll(async () => {
  await runMigrations(config.DATABASE_URL);
});

beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE payment_claims, payment_hints, audit_log, refunds, receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
  );
  const keys = await getRedis().keys('kestrel:*');
  if (keys.length) await getRedis().del(...keys);
  invoices.clear();
  alerts.length = 0;
  listing = undefined;
  reconcileDeps.now = () => NOW;
  reconcileDeps.sweepRelayRefunds = async () => ({ checked: 0, refunded: 0 });
  reconcileDeps.alert = async (key, level, _m, details) => {
    alerts.push({ key, level, details });
    return true;
  };
  reconcileDeps.provider = () => ({
    invoiceState: async (id: string) => {
      const s = invoices.get(id);
      if (!s) throw new Error('unknown invoice');
      return s;
    },
    ...(listing ? { listPaidInvoices: listing } : {}),
  });
});

afterAll(async () => {
  Object.assign(reconcileDeps, original);
  await closeDb();
  await closeRedis();
});

// ---------- reconciliation ----------

describe('daily reconciliation', () => {
  test('a clean day: ok, no critical alert, report stored', async () => {
    const f = await order('fulfilled');
    await order('landed');
    await order('bridged');
    await order('built', { at: NOW - 10 * 60_000 });
    await order('expired');
    await getDb()
      .insert(receipts)
      .values({
        orderHash: `0x${hex(77)}`,
        orderId: f,
        relayRequestId: `0x${hex(1)}`,
        amountIn: DEP,
        fee: FEE,
        txHash: `0x${hex(88)}`,
        logIndex: 0,
        block: 10n,
        ts: new Date(NOW - 1000),
      });
    const r = await runReconcile();
    expect(r.mismatches).toEqual([]);
    expect(r.stuck).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.counts.orders).toBe(5);
    expect(r.counts.receipts).toBe(1);
    expect(r.counts.claims).toBe(6);
    expect(r.counts.ordersWithoutReceipt).toBe(2);
    expect(r.accounts.relay_in_flight).toBe(DEP.toString()); // the landed order only
    expect(r.accounts.provider_invoice).toBe((2n * DEP).toString());
    expect(alerts).toEqual([]);
    const stored = JSON.parse((await getRedis().get(reconcileSettings.lastReportKey)) ?? '{}');
    expect(stored.ok).toBe(true);
    expect(r.notes.some((n) => n.includes('cannot list'))).toBe(true);
  });

  test('r1b-money-08: a deposit or fee posting with no on-chain claim is a mismatch; a claim with no posting too', async () => {
    const a = await order('landed', { claims: ['deposit'] });
    const b = await order('landed', { postings: [], claims: ['deposit', 'fee'] });
    const r = await runReconcile();
    expect(r.ok).toBe(false);
    expect(r.mismatches).toContainEqual({
      kind: 'ledger_posting_without_claim',
      orderId: a,
      detail: { posting: 'fee' },
    });
    expect(r.mismatches).toContainEqual({
      kind: 'claim_without_posting',
      orderId: b,
      detail: { claim: 'deposit' },
    });
    expect(r.counts.claims).toBe(3);
  });
  test('mismatches are listed and raise one critical alert', async () => {
    const missingBridge = await order('fulfilled', { postings: ['deposit', 'fee'] });
    const expiredButPaid = await order('expired', { invoice: 'paid' });
    const fulfilledUnpaid = await order('fulfilled', { invoice: 'failed' });
    const refundedNoRow = await order('refunded', { postings: [] });
    const builtWithPosting = await order('built', { postings: ['deposit'] });
    const wrongReceipt = await order('paid');
    await getDb()
      .insert(receipts)
      .values([
        {
          orderHash: `0x${hex(1)}`,
          orderId: wrongReceipt,
          relayRequestId: `0x${hex(500)}`,
          amountIn: DEP - 1n,
          fee: FEE,
          txHash: `0x${hex(2)}`,
          logIndex: 0,
          block: 1n,
          ts: new Date(NOW - 1000),
        },
        {
          orderHash: `0x${hex(3)}`,
          orderId: null,
          relayRequestId: `0x${hex(501)}`,
          amountIn: DEP,
          fee: FEE,
          txHash: `0x${hex(4)}`,
          logIndex: 0,
          block: 1n,
          ts: new Date(NOW - 1000),
        },
      ]);
    const r = await runReconcile();
    const kinds = (id?: string) => r.mismatches.filter((m) => !id || m.orderId === id).map((m) => m.kind);
    expect(kinds(missingBridge)).toContain('ledger_missing_posting');
    expect(kinds(expiredButPaid)).toContain('invoice_paid_order_expired');
    expect(kinds(fulfilledUnpaid)).toContain('invoice_not_paid');
    expect(kinds(refundedNoRow)).toContain('refunded_without_refund_row');
    expect(kinds(refundedNoRow)).toContain('ledger_refund_count');
    expect(kinds(builtWithPosting)).toContain('ledger_unexpected_posting');
    expect(kinds(wrongReceipt)).toContain('receipt_amount_mismatch');
    expect(kinds()).toContain('receipt_without_order');
    expect(r.ok).toBe(false);
    expect(alerts.length).toBe(1);
    expect(alerts[0]?.level).toBe('critical');
    expect(alerts[0]?.key).toBe('reconcile:2026-12-19');
    // the alert names kinds and order ids, never a buyer address
    expect(JSON.stringify(alerts[0]?.details)).not.toContain(BUYER);
  });

  test('a ledger row added out of band is drift: orphan, unbalanced, account off', async () => {
    await order('fulfilled');
    await getDb().insert(ledgerEntries).values({
      entryRef: 'manual:1',
      orderId: null,
      account: 'fee_safe',
      debit: 5n,
      credit: 0n,
      assetAmt: 5n,
      asset: 'USDG',
      chain: 4663,
    });
    const r = await runReconcile();
    const kinds = r.mismatches.map((m) => m.kind);
    expect(kinds).toContain('ledger_orphan_rows');
    expect(kinds).toContain('ledger_not_balanced');
    expect(kinds).toContain('ledger_account_drift');
  });

  test('a posting amount changed by hand is caught, even outside the window', async () => {
    const id = await order('fulfilled', { at: NOW - 10 * 86_400_000 });
    await getDb().execute(
      sql`UPDATE ledger_entries SET debit = debit + 1 WHERE entry_ref = ${`bridge:${id}`} AND debit > 0`,
    );
    const r = await runReconcile();
    expect(r.counts.orders).toBe(0);
    const m = r.mismatches.find((x) => x.orderId === id);
    expect(m?.kind).toBe('ledger_unbalanced_pair');
    expect(m?.detail?.outsideWindow).toBe(true);
    expect(r.mismatches.some((x) => x.kind === 'ledger_account_drift')).toBe(true);
  });

  test('refund rows agree with the state; a matched refund order is clean', async () => {
    const id = await order('landed');
    await getDb().execute(sql`UPDATE orders SET status = 'refunded' WHERE id = ${id}`);
    await postLedger(getDb(), {
      ref: `relay-refund:${id}`,
      orderId: id,
      debitAccount: 'buyer',
      creditAccount: 'relay_in_flight',
      usdMicros: DEP,
      assetAmt: DEP,
      asset: 'USDG',
    });
    await getDb()
      .insert(refunds)
      .values({
        orderId: id,
        asset: 'USDG',
        amount: DEP,
        toAddress: BUYER,
        txHash: `0x${hex(9)}`,
        source: 'relay',
        reason: 'r',
      });
    invoices.set(`inv_${seq}`, 'expired');
    const r = await runReconcile();
    expect(r.mismatches).toEqual([]);
    expect(r.accounts.relay_in_flight).toBe('0');
  });

  test('stuck orders are listed wherever they were created', async () => {
    const old = await order('landed', { at: NOW - 5 * 86_400_000, landedAgoSec: 2 * 3600 });
    const review = await order('review', { at: NOW - 3 * 86_400_000, postings: [] });
    await order('landed'); // fresh
    const r = await runReconcile();
    expect(r.stuck.map((s) => s.orderId).sort()).toEqual([old, review].sort());
    expect(r.ok).toBe(false);
    expect(alerts[0]?.level).toBe('critical');
  });

  test('a Provider that lists paid invoices: each must be exactly one order', async () => {
    await order('fulfilled');
    listing = async () => [`inv_${seq}`, 'inv_nobody'];
    const r = await runReconcile();
    expect(r.mismatches).toEqual([
      { kind: 'paid_invoice_not_one_order', detail: { invoiceId: 'inv_nobody', orders: 0 } },
    ]);
  });

  test('an unreadable invoice is a mismatch (fail closed), and the window is honoured', async () => {
    const id = await order('fulfilled');
    invoices.delete(`inv_${seq}`);
    await order('fulfilled', { at: NOW - 3 * 86_400_000 });
    const r = await runReconcile();
    expect(r.counts.orders).toBe(1);
    expect(r.mismatches).toEqual([
      { kind: 'invoice_unreadable', orderId: id, detail: { status: 'fulfilled' } },
    ]);
    await expect(runReconcile({ from: new Date(NOW), to: new Date(NOW - 1) })).rejects.toThrow('before');
  });

  test('runs the Relay refund sweep first and counts what it closed', async () => {
    reconcileDeps.sweepRelayRefunds = async () => ({ checked: 2, refunded: 1 });
    const r = await runReconcile();
    expect(r.counts.relayRefundsClosed).toBe(1);
    reconcileDeps.sweepRelayRefunds = async () => {
      throw new Error('relay down');
    };
    expect((await runReconcile()).notes.some((n) => n.includes('relay down'))).toBe(true);
  });
});

describe('settlement jobs', () => {
  test('names, dispatch and schedules on the queue', async () => {
    expect(isSettlementJob(SETTLEMENT_JOBS.reconcile)).toBe(true);
    expect(isSettlementJob('advance')).toBe(false);
    const out = (await runSettlementJob({ name: SETTLEMENT_JOBS.reconcile })) as { ok: boolean };
    expect(out.ok).toBe(true);
    expect(isSettlementJob(SETTLEMENT_JOBS.latePayments)).toBe(true);
    expect(await runSettlementJob({ name: SETTLEMENT_JOBS.latePayments })).toEqual({ found: 0, moved: 0 });
    await expect(runSettlementJob({ name: 'nope' })).rejects.toThrow('unknown');
    const conn = createRedis();
    const q = new Queue('orders', { connection: conn, prefix: 'kestrel-settle-test' });
    try {
      await scheduleSettlementJobs(q);
      await scheduleSettlementJobs(q); // idempotent
      const ids = await getRedis().zrange('kestrel-settle-test:orders:repeat', '0', '-1');
      expect(ids.sort()).toEqual([
        'settlement-forget-emails',
        'settlement-late-payments',
        'settlement-reconcile',
        'settlement-relay-refunds',
      ]);
    } finally {
      await q.obliterate({ force: true });
      await q.close();
      await conn.quit();
    }
  });
});

// ---------- ledger statements and exports ----------

describe('ledger statement', () => {
  test('per org, period bounds, opening balance and closing totals', async () => {
    await order('fulfilled', { orgId: 'org_a' });
    await order('landed', { orgId: 'org_b' });
    await getDb().execute(
      sql`UPDATE ledger_entries SET ts = ${new Date(NOW - 40 * 86_400_000).toISOString()}::timestamptz WHERE org_id = 'org_a' AND entry_ref LIKE 'deposit:%'`,
    );
    const from = new Date(NOW - 7 * 86_400_000);
    const to = new Date(NOW + 1000);
    const a = await ledgerStatement({ orgId: 'org_a', from, to });
    expect(a.rows.every((r) => r.org_id === 'org_a')).toBe(true);
    expect(a.rows.length).toBe(4); // fee and bridge in the period; deposit before it
    const relay = a.totals.find((t) => t.account === 'relay_in_flight');
    expect(relay).toEqual({
      account: 'relay_in_flight',
      opening_micros: DEP.toString(),
      debit_micros: '0',
      credit_micros: DEP.toString(),
      closing_micros: '0',
    });
    const all = await ledgerStatement({ orgId: null, from: new Date(NOW - 90 * 86_400_000), to });
    expect(all.rows.length).toBe(10);
    expect(new Set(all.rows.map((r) => r.org_id))).toEqual(new Set(['org_a', 'org_b']));
    expect(Object.keys(all.rows[0] ?? {})).toEqual([...STATEMENT_COLUMNS]);
    await expect(ledgerStatement({ orgId: null, from: to, to: from })).rejects.toThrow('before its end');
    await expect(
      ledgerStatement({ orgId: null, from: new Date(0), to: new Date(400 * 86_400_000) }),
    ).rejects.toThrow('at most');
    const saved = statementSettings.maxRows;
    statementSettings.maxRows = 2;
    try {
      await expect(ledgerStatement({ orgId: null, from, to })).rejects.toThrow('shorter period');
    } finally {
      statementSettings.maxRows = saved;
    }
  });

  test('cost center comes through from org_orders when that table exists', async () => {
    const id = await order('landed', { orgId: 'org_cc' });
    const [{ n } = { n: 0 }] = (await getDb().execute(
      sql`select count(*)::int as n from information_schema.columns where table_name = 'org_orders' and column_name = 'cost_center'`,
    )) as unknown as { n: number }[];
    const st0 = await ledgerStatement({
      orgId: 'org_cc',
      from: new Date(NOW - 86_400_000),
      to: new Date(NOW + 1000),
    });
    expect(st0.rows.every((r) => r.cost_center === '')).toBe(true);
    if (Number(n) !== 1) return; // the orgs migration is not in this database yet
    await getDb().execute(
      sql`insert into orgs (id, name) values ('org_cc', 'Test org') on conflict do nothing`,
    );
    await getDb().execute(
      sql`insert into org_members (id, org_id, role) values ('mem_cc', 'org_cc', 'buyer') on conflict do nothing`,
    );
    await getDb().execute(
      sql`insert into org_orders (order_id, org_id, member_id, amount_micros, cost_center) values (${id}, 'org_cc', 'mem_cc', 50000000, 'CC-42')`,
    );
    costCenterCacheReset();
    const st = await ledgerStatement({
      orgId: 'org_cc',
      from: new Date(NOW - 86_400_000),
      to: new Date(NOW + 1000),
    });
    expect(st.rows.every((r) => r.cost_center === 'CC-42')).toBe(true);
    await getDb().execute(sql`delete from org_orders where order_id = ${id}`);
    await getDb().execute(sql`delete from org_members where id = 'mem_cc'`);
    await getDb().execute(sql`delete from orgs where id = 'org_cc'`);
  });

  test('CSV: stable header, quoting, and formulas made inert', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-5')).toBe('-5');
    expect(csvCell('@SUM')).toBe("'@SUM");
    const csv = toCsv(['a', 'b'] as const, [{ a: '1', b: 'x,y' }]);
    expect(csv).toBe('a,b\r\n1,"x,y"\r\n');
  });

  test('dates: a day, a day as the end (inclusive), a full time, and nonsense', () => {
    expect(parseBound('2026-12-01', false)?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(parseBound('2026-12-01', true)?.toISOString()).toBe('2026-12-02T00:00:00.000Z');
    expect(parseBound('2026-12-01T05:00:00+02:00', false)?.toISOString()).toBe('2026-12-01T03:00:00.000Z');
    expect(parseBound('2026-02-30', false)).toBeNull();
    expect(parseBound('yesterday', false)).toBeNull();
    expect(parseBound('2026-12-01T05:00:00', false)).toBeNull(); // no zone
  });
});

describe('GET /v1/ledger', () => {
  function app(authorize?: LedgerAuthorize) {
    const a = new Hono<Env>();
    a.onError(jsonError);
    a.notFound(notFound);
    mountLedgerRoutes(a, { authorize, now: () => new Date(NOW + 1000) });
    return a;
  }

  test('refuses by default (401) so nothing leaks before API keys exist', async () => {
    await order('fulfilled', { orgId: 'org_a' });
    const res = await app().request('/v1/ledger');
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('UNAUTHENTICATED');
  });

  test("an org's caller sees only its own entries; JSON and CSV agree", async () => {
    await order('fulfilled', { orgId: 'org_a' });
    await order('fulfilled', { orgId: 'org_b' });
    const a = app(() => ({ orgId: 'org_a' }));
    const j = await a.request('/v1/ledger?from=2026-12-01&to=2026-12-19');
    expect(j.status).toBe(200);
    expect(j.headers.get('cache-control')).toBe('no-store');
    const st = (await j.json()) as { rows: { org_id: string }[]; totals: unknown[]; orgId: string };
    expect(st.orgId).toBe('org_a');
    expect(st.rows.length).toBe(6);
    expect(st.rows.every((r) => r.org_id === 'org_a')).toBe(true);
    const c = await a.request('/v1/ledger?from=2026-12-01&to=2026-12-19&format=csv');
    expect(c.headers.get('content-type')).toContain('text/csv');
    expect(c.headers.get('content-disposition')).toContain(
      'kestrel-ledger-entries-2026-12-01-2026-12-20.csv',
    );
    const lines = (await c.text()).trimEnd().split('\r\n');
    expect(lines[0]).toBe(STATEMENT_COLUMNS.join(','));
    expect(lines.length).toBe(7);
    const t = await a.request('/v1/ledger?from=2026-12-01&format=csv&part=totals');
    expect((await t.text()).split('\r\n')[0]).toBe(
      'account,opening_micros,debit_micros,credit_micros,closing_micros',
    );
  });

  test('bad input is a plain 400', async () => {
    const a = app(() => ({ orgId: null }));
    for (const q of [
      'format=xml',
      'from=yesterday',
      'from=2026-12-10&to=2026-12-01',
      'from=2020-01-01&to=2026-12-01',
    ])
      expect((await a.request(`/v1/ledger?${q}`)).status).toBe(400);
  });

  test('the documented path is served once mounted (what openapi.test.ts checks on the real app)', async () => {
    const doc = openApiDocument();
    expect(doc.paths['/v1/ledger']?.get).toBeDefined();
    const res = await app().request('/v1/ledger');
    const body = (await res.json()) as { error?: { message?: string } };
    expect(res.status === 404 && body.error?.message === 'Not found').toBe(false);
  });
});

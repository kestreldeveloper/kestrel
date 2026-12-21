import { sql } from 'drizzle-orm';
import { type DbOrTx, getDb } from '../../db/client';
import { AppError } from '../../lib/errors';

// Ledger statements and exports (spec section 4 "Ledger"): read-only over ledger_entries. A statement covers a period
// [from, to) for one org (orgId set) or for everything (orgId null): every entry in order, plus per-account totals
// (opening balance before `from`, debits and credits in the period, closing balance). Amounts are USD micros
// (6 decimals) as strings. The cost center comes through from org_orders.cost_center when that table exists.

/** Column order of the entries export. Stable: append new columns at the end, never reorder. */
export const STATEMENT_COLUMNS = [
  'id',
  'ts',
  'org_id',
  'order_id',
  'entry_ref',
  'account',
  'debit_micros',
  'credit_micros',
  'asset',
  'asset_amount',
  'chain',
  'cost_center',
] as const;
export type StatementColumn = (typeof STATEMENT_COLUMNS)[number];
export type StatementRow = Record<StatementColumn, string>;

/** Column order of the totals export. Stable as above. */
export const TOTALS_COLUMNS = [
  'account',
  'opening_micros',
  'debit_micros',
  'credit_micros',
  'closing_micros',
] as const;
export type TotalsRow = Record<(typeof TOTALS_COLUMNS)[number], string>;

export type Statement = {
  orgId: string | null;
  from: string;
  to: string;
  columns: readonly string[];
  rows: StatementRow[];
  totals: TotalsRow[];
};

export const statementSettings = {
  /** Most entries one statement returns; a longer period is refused with a plain message. */
  maxRows: 50_000,
  /** Longest period one statement covers. */
  maxDays: 366,
};

let costCenterCache: { at: number; present: boolean } | null = null;

/** Forget the cached column check (tests, or right after a migration). */
export function costCenterCacheReset(): void {
  costCenterCache = null;
}

/** True when org_orders(order_id, cost_center) exists (the orgs lane's migration). Cached for a minute. */
async function hasCostCenter(db: DbOrTx): Promise<boolean> {
  if (costCenterCache && Date.now() - costCenterCache.at < 60_000) return costCenterCache.present;
  const rows = (await db.execute(sql`
    select count(*)::int as n from information_schema.columns
    where table_schema = current_schema() and table_name = 'org_orders' and column_name in ('order_id', 'cost_center')
  `)) as unknown as { n: number }[];
  const present = Number(rows[0]?.n ?? 0) === 2;
  costCenterCache = { at: Date.now(), present };
  return present;
}

const str = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  return String(v);
};

/** Builds a statement. Throws a plain VALIDATION error for a bad or too long period. */
export async function ledgerStatement(
  p: { orgId: string | null; from: Date; to: Date },
  db: DbOrTx = getDb(),
): Promise<Statement> {
  if (Number.isNaN(p.from.getTime()) || Number.isNaN(p.to.getTime()))
    throw new AppError('VALIDATION', 'Give the period as dates, for example from=2026-12-01&to=2026-12-31.');
  if (!(p.from < p.to)) throw new AppError('VALIDATION', 'The start of the period must be before its end.');
  if (p.to.getTime() - p.from.getTime() > statementSettings.maxDays * 86_400_000)
    throw new AppError('VALIDATION', `A statement covers at most ${statementSettings.maxDays} days.`);
  const org = p.orgId === null ? sql`true` : sql`le.org_id = ${p.orgId}`;
  // raw SQL parameters go to postgres-js as text: pass times as ISO strings with a cast
  const fromTs = sql`${p.from.toISOString()}::timestamptz`;
  const toTs = sql`${p.to.toISOString()}::timestamptz`;
  const cc = await hasCostCenter(db);
  const ccCol = cc ? sql`oo.cost_center` : sql`null::text`;
  const ccJoin = cc ? sql`left join org_orders oo on oo.order_id = le.order_id` : sql``;
  const countRows = (await db.execute(sql`
    select count(*)::int as n from ledger_entries le
    where ${org} and le.ts >= ${fromTs} and le.ts < ${toTs}
  `)) as unknown as { n: number }[];
  if (Number(countRows[0]?.n ?? 0) > statementSettings.maxRows)
    throw new AppError(
      'VALIDATION',
      `This period has more than ${statementSettings.maxRows} entries. Choose a shorter period.`,
    );
  const entries = (await db.execute(sql`
    select le.id, le.ts, le.org_id, le.order_id, le.entry_ref, le.account, le.debit, le.credit, le.asset,
           le.asset_amt, le.chain, ${ccCol} as cost_center
    from ledger_entries le ${ccJoin}
    where ${org} and le.ts >= ${fromTs} and le.ts < ${toTs}
    order by le.ts asc, le.id asc
  `)) as unknown as Record<string, unknown>[];
  const totals = (await db.execute(sql`
    select le.account,
           coalesce(sum(case when le.ts < ${fromTs} then le.debit - le.credit else 0 end), 0)::text as opening,
           coalesce(sum(case when le.ts >= ${fromTs} and le.ts < ${toTs} then le.debit else 0 end), 0)::text as debit,
           coalesce(sum(case when le.ts >= ${fromTs} and le.ts < ${toTs} then le.credit else 0 end), 0)::text as credit
    from ledger_entries le
    where ${org} and le.ts < ${toTs}
    group by le.account
    order by le.account asc
  `)) as unknown as { account: string; opening: string; debit: string; credit: string }[];
  return {
    orgId: p.orgId,
    from: p.from.toISOString(),
    to: p.to.toISOString(),
    columns: STATEMENT_COLUMNS,
    rows: entries.map((e) => ({
      id: str(e.id),
      ts: e.ts instanceof Date ? e.ts.toISOString() : new Date(String(e.ts)).toISOString(),
      org_id: str(e.org_id),
      order_id: str(e.order_id),
      entry_ref: str(e.entry_ref),
      account: str(e.account),
      debit_micros: str(e.debit),
      credit_micros: str(e.credit),
      asset: str(e.asset),
      asset_amount: str(e.asset_amt),
      chain: str(e.chain),
      cost_center: str(e.cost_center),
    })),
    totals: totals.map((t) => ({
      account: t.account,
      opening_micros: t.opening,
      debit_micros: t.debit,
      credit_micros: t.credit,
      closing_micros: (BigInt(t.opening) + BigInt(t.debit) - BigInt(t.credit)).toString(),
    })),
  };
}

/** One CSV cell: quoted when needed, and text that a spreadsheet would run as a formula is made inert. */
export function csvCell(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) && !/^-?\d+$/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function toCsv<C extends string>(columns: readonly C[], rows: Record<C, string>[]): string {
  const lines = [columns.join(',')];
  for (const r of rows) lines.push(columns.map((c) => csvCell(r[c] ?? '')).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

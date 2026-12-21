import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { ledgerStatement, STATEMENT_COLUMNS, TOTALS_COLUMNS, toCsv } from './ledger';

// GET /v1/ledger (spec section 5): the caller's ledger statement for a period as JSON or CSV.
// Auth is a hook: `authorize(c)` returns { orgId } for an org's caller, { orgId: null } for an operator who may read
// everything, or null to refuse. The default refuses everyone (401), so nothing leaks before API keys are wired.

export type LedgerAuth = { orgId: string | null };
export type LedgerAuthorize = (c: Context<Env>) => LedgerAuth | null | Promise<LedgerAuth | null>;

export const refuseAll: LedgerAuthorize = () => null;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

/** A day (YYYY-MM-DD, UTC) or a full timestamp with a zone. A day given as `to` includes that whole day. */
export function parseBound(v: string, end: boolean): Date | null {
  if (DAY.test(v)) {
    const d = new Date(`${v}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) return null;
    return end ? new Date(d.getTime() + 86_400_000) : d;
  }
  if (STAMP.test(v)) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

const Query = z.object({
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  format: z.enum(['json', 'csv']).default('json'),
  part: z.enum(['entries', 'totals']).default('entries'),
});

/**
 * Mounts GET /v1/ledger (entries or totals, JSON or CSV) on `app`. `authorize` decides who may read it (refused for
 * everyone when not given); `now` is injectable for tests.
 */
export function mountLedgerRoutes(
  app: Hono<Env>,
  opts: { authorize?: LedgerAuthorize; now?: () => Date } = {},
) {
  const authorize = opts.authorize ?? refuseAll;
  const now = opts.now ?? (() => new Date());
  app.get('/v1/ledger', async (c) => {
    const auth = await authorize(c);
    if (!auth) throw new AppError('UNAUTHENTICATED', 'Use an API key that may read this ledger.');
    const q = Query.safeParse(c.req.query());
    if (!q.success)
      throw new AppError('VALIDATION', 'Use format=json or format=csv, and part=entries or part=totals.');
    const n = now();
    const from = q.data.from
      ? parseBound(q.data.from, false)
      : new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1));
    const to = q.data.to ? parseBound(q.data.to, true) : n;
    if (!from || !to)
      throw new AppError(
        'VALIDATION',
        'Give from and to as YYYY-MM-DD or as a full time with a zone, like 2026-12-01T00:00:00Z.',
      );
    const st = await ledgerStatement({ orgId: auth.orgId, from, to });
    c.header('cache-control', 'no-store');
    if (q.data.format === 'csv') {
      const body =
        q.data.part === 'totals' ? toCsv(TOTALS_COLUMNS, st.totals) : toCsv(STATEMENT_COLUMNS, st.rows);
      const name = `kestrel-ledger-${q.data.part}-${st.from.slice(0, 10)}-${st.to.slice(0, 10)}.csv`;
      c.header('content-type', 'text/csv; charset=utf-8');
      c.header('content-disposition', `attachment; filename="${name}"`);
      return c.body(body, 200);
    }
    return c.json(st, 200);
  });
}

import { createHash } from 'node:crypto';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { AppError } from '../../lib/errors';
import type { Env } from '../../lib/http';
import { idempotency } from '../../lib/idempotency';
import { clientIpFrom, enforceLimit, enforceOrgOrderLimit } from '../../lib/ratelimit';
import { type Actor, type AuthEnv, jsonBody, readSession } from '../auth/http';
import { membershipsOf } from '../auth/service';
import { countryOf, peerOf } from '../fraud/geofence';
import { enqueueAdvance } from '../orders/worker';
import { authenticateKey } from '../orgs/apikeys';
import { ORG_ID } from '../orgs/repository';
import { toCsv } from './csv';
import { COLUMNS, MAX_UPLOAD_BYTES, type RawRow, rowsFromCsv } from './rows';
import {
  batchView,
  buildPayment,
  createBatch,
  getBatchRow,
  listBatches,
  paymentOf,
  requestApproval,
  rowViews,
  submitBatchPayment,
} from './service';

// /v1/orgs/:id/batches (spec section 5, bulk card batches). Writes: a buyer or owner signed in, or an API key of the
// org with `batches:write`. Reads: any member, or any API key of the org.

export const BATCH_SCOPE = 'batches:write';
const ORG_API_LIMIT_PER_MIN = 600;
const WRITE_ROLES = new Set(['owner', 'buyer']);

const cell = z.union([z.string(), z.number()]).transform((v) => String(v));
const JsonRow = z.object({
  product: cell,
  amount: cell,
  recipient_email: cell,
  memo: cell.optional().nullable(),
  cost_center: cell.optional().nullable(),
  region: cell.optional().nullable(),
});
const UploadBody = z.union([
  z.object({ csv: z.string().min(1) }).strict(),
  z.object({ rows: z.array(JsonRow).min(1).max(1000) }).strict(),
]);
const PayBody = z.object({
  buyer: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  atomic: z.boolean(),
});
const SubmittedBody = z.object({
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  feeTxHash: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .optional(),
});

async function actorOf(c: Context<AuthEnv>): Promise<Actor> {
  const set = c.get('actor');
  if (set) return set;
  const orgId = c.req.param('id') ?? '';
  const key = (c.req.header('authorization') ?? '').match(/^Bearer\s+(kst_\S+)$/)?.[1];
  if (key) {
    const k = await authenticateKey(key);
    if (!k) throw new AppError('UNAUTHENTICATED', 'This API key is not valid.');
    if (k.orgId !== orgId) throw new AppError('FORBIDDEN', 'This API key belongs to another organization.');
    await enforceLimit(c, 'apikey', k.keyId, k.rateLimit, 60);
    await enforceLimit(c, 'apiorg', k.orgId, ORG_API_LIMIT_PER_MIN, 60);
    return { orgId, memberId: k.memberId, role: 'api', via: 'api_key', scopes: k.scopes, keyId: k.keyId };
  }
  const principal = c.get('principal');
  if (!principal) throw new AppError('UNAUTHENTICATED', 'Sign in first.');
  const m = ORG_ID.test(orgId) ? (await membershipsOf(principal)).find((x) => x.orgId === orgId) : undefined;
  if (!m) throw new AppError('FORBIDDEN', 'You are not a member of this organization.');
  return { orgId, memberId: m.memberId, role: m.role, via: 'session', scopes: [] };
}

async function reader(c: Context<AuthEnv>): Promise<Actor> {
  const a = await actorOf(c);
  if (a.orgId !== c.req.param('id'))
    throw new AppError('FORBIDDEN', 'You are not a member of this organization.');
  return a;
}

async function writer(c: Context<AuthEnv>): Promise<Actor> {
  const a = await reader(c);
  if (a.via === 'api_key') {
    if (!a.scopes.includes(BATCH_SCOPE))
      throw new AppError('FORBIDDEN', `This API key needs the ${BATCH_SCOPE} scope for this.`);
    return a;
  }
  if (!WRITE_ROLES.has(a.role))
    throw new AppError('FORBIDDEN', 'Only a buyer or an owner can order cards in bulk.');
  return a;
}

/** The upload as raw rows: a CSV document (text/csv or {csv}) or JSON rows ({rows}). At most 256 KB. */
async function uploadRows(c: Context<AuthEnv>): Promise<RawRow[]> {
  const text = await c.req.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_UPLOAD_BYTES)
    throw new AppError('VALIDATION', 'The upload is larger than 256 KB. Split it into several files.');
  const type = (c.req.header('content-type') ?? '').toLowerCase();
  if (type.startsWith('text/csv')) return rowsFromCsv(text);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new AppError('VALIDATION', 'Send the CSV as text/csv, or JSON with a csv string or a rows list.');
  }
  const parsed = UploadBody.safeParse(json);
  if (!parsed.success)
    throw new AppError(
      'VALIDATION',
      `Send {"csv": "..."} or {"rows": [...]} with the columns ${COLUMNS.join(', ')} (the last three are optional).`,
    );
  if ('csv' in parsed.data) return rowsFromCsv(parsed.data.csv);
  return parsed.data.rows.map((r) => ({
    product: r.product,
    amount: r.amount,
    recipient_email: r.recipient_email,
    memo: r.memo ?? undefined,
    cost_center: r.cost_center ?? undefined,
    region: r.region ?? undefined,
  }));
}

/** Two callers never share an idempotency key: the auth header or the session cookie, hashed. */
const caller = (c: Context<Env>) =>
  `batch:${createHash('sha256')
    .update(`${c.req.header('authorization') ?? ''}|${c.req.header('cookie') ?? ''}`)
    .digest('hex')}`;

/**
 * Mounts the bulk order routes under /v1/orgs/:id/batches: upload (CSV or JSON rows), read, report.csv, ask for
 * approval, build the payment (/pay) and report the payment transaction (/submitted). Session members need a buyer
 * or owner role; API keys need the batch scope. Hints from /submitted are kept per reporting member (MON-L3).
 */
export function batchRoutes(app: Hono<Env>): void {
  app.use('/v1/orgs/:id/batches', idempotency({ caller }));
  const r = new Hono<AuthEnv>();
  for (const p of ['/v1/orgs/:id/batches', '/v1/orgs/:id/batches/*']) {
    r.use(p, readSession);
    r.use(p, async (c, next) => {
      c.header('cache-control', 'no-store');
      await next();
    });
  }

  r.post('/v1/orgs/:id/batches', async (c) => {
    const a = await writer(c);
    await enforceOrgOrderLimit(c, a.orgId);
    const raw = await uploadRows(c);
    const { batch, rows } = await createBatch({
      orgId: a.orgId,
      memberId: a.memberId,
      raw,
      country: countryOf(c),
    });
    return c.json(
      {
        batch: batchView(batch),
        report: rows.map((r) => ({ row: r.row, ok: r.ok, reason: r.reason })),
      },
      201,
    );
  });

  r.get('/v1/orgs/:id/batches', async (c) => {
    const a = await reader(c);
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50) || 50, 1), 100);
    const beforeQ = c.req.query('before');
    const before = beforeQ ? new Date(beforeQ) : null;
    if (before && Number.isNaN(before.getTime())) throw new AppError('VALIDATION', 'Bad before date.');
    const list = await listBatches(a.orgId, { limit, before });
    return c.json({ batches: list.map(batchView) });
  });

  r.get('/v1/orgs/:id/batches/:batchId', async (c) => {
    const a = await reader(c);
    const b = await getBatchRow(a.orgId, c.req.param('batchId'));
    const payment = await paymentOf(b);
    return c.json({ batch: batchView(b), rows: await rowViews(b.id), payment });
  });

  r.get('/v1/orgs/:id/batches/:batchId/report.csv', async (c) => {
    const a = await reader(c);
    const b = await getBatchRow(a.orgId, c.req.param('batchId'));
    const rows = await rowViews(b.id);
    const csv = toCsv([
      ['row', 'product', 'amount_usd', 'status', 'reason', 'last4', 'support_id', 'memo', 'cost_center'],
      ...rows.map((r) => [
        r.row,
        r.productId,
        r.amountUsd,
        r.status,
        r.reason,
        r.last4,
        r.supportId,
        r.memo,
        r.costCenter,
      ]),
    ]);
    c.header('content-type', 'text/csv; charset=utf-8');
    c.header('content-disposition', `attachment; filename="${b.id}.csv"`);
    c.header('x-content-type-options', 'nosniff');
    return c.body(csv);
  });

  r.post('/v1/orgs/:id/batches/:batchId/approval', async (c) => {
    const a = await writer(c);
    const ans = await requestApproval({
      orgId: a.orgId,
      memberId: a.memberId,
      batchId: c.req.param('batchId'),
    });
    if (ans.decision === 'allow') return c.json({ decision: 'allow', batch: batchView(ans.batch) });
    return c.json(
      {
        decision: 'needs_approval',
        batch: batchView(ans.batch),
        approvalRequestId: ans.approvalRequestId,
        subjectHash: ans.subjectHash,
        threshold: ans.threshold,
        approvers: ans.approvers,
        expiresAt: ans.expiresAt.toISOString(),
      },
      202,
    );
  });

  r.post('/v1/orgs/:id/batches/:batchId/pay', async (c) => {
    const a = await writer(c);
    await enforceOrgOrderLimit(c, a.orgId);
    const b = await jsonBody(
      c,
      PayBody,
      'Send the paying wallet (buyer) and whether it can batch calls (atomic).',
    );
    const payment = await buildPayment({
      orgId: a.orgId,
      memberId: a.memberId,
      batchId: c.req.param('batchId'),
      buyer: b.buyer as `0x${string}`,
      atomic: b.atomic,
      country: countryOf(c),
      ip: clientIpFrom(c, peerOf(c)) || null,
    });
    return c.json(payment);
  });

  r.post('/v1/orgs/:id/batches/:batchId/submitted', async (c) => {
    const a = await writer(c);
    const b = await jsonBody(c, SubmittedBody, 'Send the transaction hash (txHash) that paid the batch.');
    const out = await submitBatchPayment(
      a.orgId,
      c.req.param('batchId'),
      b.feeTxHash ? [b.txHash, b.feeTxHash] : [b.txHash],
      a.memberId,
    );
    if (out.stored) for (const id of out.orderIds) await enqueueAdvance(id).catch(() => undefined);
    // a hint (security review r1b-money-02): accepted, never exclusive; the worker finds the payment itself
    return c.json(
      { batchId: out.batchId, txHashes: out.txHashes, duplicate: out.duplicate, stored: out.stored },
      202,
    );
  });

  app.route('/', r);
}

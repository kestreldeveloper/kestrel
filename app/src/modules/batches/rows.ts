import { createHash } from 'node:crypto';
import { keccak256, toHex } from 'viem';
import { AppError } from '../../lib/errors';
import type { Policy } from '../orgs/policy';
import type { Product } from '../provider';
import { CsvError, parseCsv } from './csv';

// The rows of a bulk upload: CSV text or JSON rows in, a per-row report out. Validation is pure: the caller loads the
// catalog, the policy, the period's spend and each email's recent card count. Reasons are plain words for the person
// who wrote the file.

export const COLUMNS = ['product', 'amount', 'recipient_email', 'memo', 'cost_center', 'region'] as const;
const REQUIRED = ['product', 'amount', 'recipient_email'] as const;
export const MAX_UPLOAD_BYTES = 256 * 1024;
/** The same email check as the single-card checkout. */
export const EMAIL_RE = /^[^\s@,]{1,64}@[^\s@,]+\.[^\s@,]{2,}$/;
const AMOUNT_RE = /^\d{1,6}(\.\d{1,2})?$/;
const REGION_RE = /^([A-Z]{2}|GLOBAL)$/;

export type RawRow = {
  product: string;
  amount: string;
  recipient_email: string;
  memo?: string;
  cost_center?: string;
  region?: string;
};

export type RowReport = {
  /** 1-based data row (the first row under the header is 1). */
  row: number;
  ok: boolean;
  /** Why the row cannot be ordered; null when ok. */
  reason: string | null;
  productId: string;
  amountMicros: bigint;
  /** The card region (the row's, or the product's when the row leaves it empty). */
  region: string | null;
  memo: string | null;
  costCenter: string | null;
  /** Normalized (trimmed, lower case); never stored in clear. */
  email: string;
  emailHash: `0x${string}`;
};

export const emailHashOf = (email: string) => keccak256(toHex(email.trim().toLowerCase()));

const usd = (micros: bigint) =>
  `${micros / 1_000_000n}.${((micros % 1_000_000n) / 10_000n).toString().padStart(2, '0')} USD`;

export const amountToMicros = (s: string) => {
  const [w = '0', f = ''] = s.split('.');
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, '0'));
};

/** CSV text to raw rows (header names are matched without case). Throws AppError VALIDATION with the line. */
export function rowsFromCsv(text: string): RawRow[] {
  let records: string[][];
  try {
    records = parseCsv(text);
  } catch (e) {
    if (e instanceof CsvError) throw new AppError('VALIDATION', `The CSV could not be read. ${e.message}`);
    throw e;
  }
  const [header, ...data] = records;
  if (!header) throw new AppError('VALIDATION', 'The file is empty. Add a header row and one row per card.');
  const names = header.map((h) => h.trim().toLowerCase());
  for (const n of names)
    if (!(COLUMNS as readonly string[]).includes(n))
      throw new AppError(
        'VALIDATION',
        `Unknown column "${n.slice(0, 40)}". The columns are ${COLUMNS.join(', ')} (the last three are optional).`,
      );
  if (new Set(names).size !== names.length)
    throw new AppError('VALIDATION', 'A column appears twice in the header row.');
  for (const r of REQUIRED)
    if (!names.includes(r)) throw new AppError('VALIDATION', `The header row has no ${r} column.`);
  return data.map((cells, i) => {
    if (cells.length !== names.length)
      throw new AppError(
        'VALIDATION',
        `Row ${i + 1} has ${cells.length} cells but the header has ${names.length}. Check for a stray comma.`,
      );
    const row: Record<string, string> = {};
    names.forEach((n, k) => {
      row[n] = cells[k] as string;
    });
    return row as RawRow;
  });
}

export type ValidateContext = {
  catalog: readonly Product[];
  policy: Policy;
  /** Face value already ordered in the current budget period. */
  spentInPeriodMicros: bigint;
  /** Cards each email hash received in the last 24 hours (the fraud velocity window). */
  recentCardsByEmail: ReadonlyMap<string, number>;
  cardsPerEmailDay: number;
  /** The fraud country gate applied to the card region. */
  regionAllowed: (region: string) => boolean;
  maxRows: number;
};

const blank = (s: string | undefined | null) => !s || s.trim() === '';

/** Checks every row; never throws for a bad row (its reason says why). Throws only for a file-level problem. */
export function validateRows(
  raw: RawRow[],
  ctx: ValidateContext,
): { rows: RowReport[]; totalMicros: bigint } {
  if (raw.length === 0) throw new AppError('VALIDATION', 'The file has a header but no rows.');
  if (raw.length > ctx.maxRows)
    throw new AppError(
      'VALIDATION',
      `A batch holds at most ${ctx.maxRows} cards; this file has ${raw.length}. Split it into several files.`,
    );
  const p = ctx.policy;
  const seen = new Map<string, number>();
  const perEmail = new Map<string, number>();
  let budgetLeft = p.budgetMicros === null ? null : p.budgetMicros - ctx.spentInPeriodMicros;
  let total = 0n;
  const rows: RowReport[] = raw.map((r, i) => {
    const productId = String(r.product ?? '').trim();
    const amountText = String(r.amount ?? '').trim();
    const email = String(r.recipient_email ?? '')
      .trim()
      .toLowerCase();
    const memo = blank(r.memo) ? null : String(r.memo).trim();
    const costCenter = blank(r.cost_center) ? null : String(r.cost_center).trim();
    const regionIn = blank(r.region) ? null : String(r.region).trim().toUpperCase();
    const product = ctx.catalog.find((x) => x.id === productId);
    const amountMicros = AMOUNT_RE.test(amountText) ? amountToMicros(amountText) : 0n;
    const region = regionIn ?? product?.region ?? null;
    const base = {
      row: i + 1,
      productId,
      amountMicros,
      region,
      memo,
      costCenter,
      email,
      emailHash: emailHashOf(email),
    };
    const bad = (reason: string): RowReport => ({ ...base, ok: false, reason });
    if (!productId) return bad('The product is empty.');
    if (!product) return bad(`There is no card product "${productId.slice(0, 64)}".`);
    if (!AMOUNT_RE.test(amountText))
      return bad('The amount must be in USD with at most 2 decimals, like 50 or 25.50.');
    if (amountMicros < product.minUsdMicros || amountMicros > product.maxUsdMicros)
      return bad(
        `The amount must be between ${usd(product.minUsdMicros)} and ${usd(product.maxUsdMicros)} for ${product.id}.`,
      );
    if (email.length > 254 || !EMAIL_RE.test(email)) return bad('The recipient email is not valid.');
    if (memo && memo.length > 200) return bad('The memo is longer than 200 characters.');
    if (costCenter && costCenter.length > 64) return bad('The cost center is longer than 64 characters.');
    if (regionIn !== null) {
      if (!REGION_RE.test(regionIn)) return bad('The region must be a 2-letter country code or GLOBAL.');
      if (product.region !== 'GLOBAL' && regionIn !== product.region)
        return bad(`${product.id} cards are for region ${product.region}, not ${regionIn}.`);
    }
    if (region && !ctx.regionAllowed(region)) return bad(`Cards cannot be issued for region ${region}.`);
    if (p.allowedProducts && !p.allowedProducts.includes(product.id))
      return bad(`The card product ${product.id} is not allowed by the organization's policy.`);
    if (p.allowedRegions && (!region || !p.allowedRegions.includes(region)))
      return bad(`Cards for region ${region ?? 'unknown'} are not allowed by the organization's policy.`);
    if (p.maxPerCardMicros !== null && amountMicros > p.maxPerCardMicros)
      return bad(`The organization allows at most ${usd(p.maxPerCardMicros)} per card.`);
    if (p.memoRequired && !memo) return bad('The organization requires a memo on every card.');
    if (p.costCenterRequired && !costCenter)
      return bad('The organization requires a cost center on every card.');
    const dupKey = `${base.emailHash}|${product.id}|${amountMicros}|${memo ?? ''}`;
    const first = seen.get(dupKey);
    if (first !== undefined) return bad(`Same recipient, product, amount and memo as row ${first}.`);
    seen.set(dupKey, i + 1);
    const already = (ctx.recentCardsByEmail.get(base.emailHash) ?? 0) + (perEmail.get(base.emailHash) ?? 0);
    if (already + 1 > ctx.cardsPerEmailDay)
      return bad(`This email would get more than ${ctx.cardsPerEmailDay} cards in 24 hours.`);
    if (budgetLeft !== null) {
      if (amountMicros > budgetLeft)
        return bad(
          `Over the organization's ${p.budgetPeriod ?? ''} budget: ${usd(budgetLeft > 0n ? budgetLeft : 0n)} is left at this row.`,
        );
      budgetLeft -= amountMicros;
    }
    perEmail.set(base.emailHash, (perEmail.get(base.emailHash) ?? 0) + 1);
    total += amountMicros;
    return { ...base, ok: true, reason: null };
  });
  return { rows, totalMicros: total };
}

/** The batch's content hash: the validated rows in order (emails as hashes), the same for CSV and JSON uploads. */
export function contentHash(rows: RowReport[]): string {
  const canon = rows.map((r) => [
    r.productId,
    r.amountMicros.toString(),
    r.emailHash,
    r.memo ?? '',
    r.costCenter ?? '',
    r.region ?? '',
  ]);
  return createHash('sha256')
    .update(JSON.stringify(['kestrel.batch-csv.v1', canon]))
    .digest('hex');
}

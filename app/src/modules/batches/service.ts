import { randomBytes } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { decodeFunctionData, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { config } from '../../config';
import { getDb } from '../../db/client';
import {
  approvalRequests,
  type BatchStatus,
  batches,
  batchRows,
  builtOps,
  cards,
  orders,
} from '../../db/schema';
import { AppError } from '../../lib/errors';
import { getRedis } from '../../lib/redis';
import { type Call, DecodeRefused, decodeBulkBatch } from '../../shared/decode';
import { assertQuoteIsSafe, depositoryAbi, QuoteRefused } from '../checkout/guard';
import { issueClient } from '../checkout/issue-client';
import { batchHash, checkoutSettings, invoiceMicros, kestrelFee, relayCap } from '../checkout/service';
import { saveRecipient } from '../delivery/service';
import { cardCountryAllowed } from '../fraud/geofence';
import { isSanctioned } from '../fraud/sanctions';
import { emailCardsToday, reserveCards, type VelocityHold, velocitySettings } from '../fraud/velocity';
import { addHints, hintBudget, liveHints, setHintState } from '../orders/payments';
import { insertBatchOrder } from '../orders/repository';
import {
  batchSubjectHash,
  createApprovalRequest,
  liveApprovalCount,
  liveStatus,
  standingStatus,
} from '../orgs/approvals';
import { BUYER_ROLES } from '../orgs/gate';
import { evaluatePolicy, periodStart } from '../orgs/policy';
import { approverCount, getMember, getPolicy, linkOrgOrder, newId, spentSince } from '../orgs/repository';
import { getProvider, ProviderError } from '../provider';
import { dailyLimitError } from '../provider/izipay-daily';
import { quoteInvoicePay } from '../relay/client';
import { batchesConfigured, decryptEmail, encryptEmail } from './crypto';
import { contentHash, emailHashOf, type RawRow, type RowReport, validateRows } from './rows';

// Bulk batches (spec section 5, owner board line 22). Upload -> per-row report -> approval over the batch hash ->
// ONE payment for the whole batch -> one order per row (orders.batch_id) -> status rolled up from the rows.
//
// Why one payment of N deposits: the Provider adapter has no multi-card invoice (CardProvider.createInvoice takes one
// product, one amount, one recipient), so every row needs its own invoice and so its own Relay EXACT_OUTPUT quote and
// deposit id. What is shared is everything else: ONE approval of the summed amount per Relay depository, N deposits,
// ONE Kestrel fee transfer, sent as ONE atomic wallet batch (EIP-5792 wallet_sendCalls with atomic, or one user
// operation). That saves an approve and a transfer per row and, above all, a signature per row. Decode before sign
// covers every call (decodeBulkBatch). Wallets without atomic batching may pay a 1-row batch only.

export const BATCH_ID = /^bat_[0-9a-f]{32}$/;
/** The org order lock the single-card gate uses (orgs/gate.ts): one org order or batch payment is built at a time. */
const orgLockKey = (orgId: string) => `orgs:checkout-lock:${orgId}`;
const UNLOCK = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

/** Injectable for tests. */
export const batchSettings = {
  maxRows: () => config.BATCH_MAX_ROWS,
  now: () => Date.now(),
  lockMs: 120_000,
};

export type BatchRow = typeof batches.$inferSelect;
export type BatchRowRow = typeof batchRows.$inferSelect;
type Who = { orgId: string; memberId: string };

const fromMicros = (v: bigint) =>
  `${v / 1_000_000n}.${((v % 1_000_000n) / 10_000n).toString().padStart(2, '0')}`;

async function activeBuyer(orgId: string, memberId: string) {
  const member = await getMember(orgId, memberId);
  if (!member || member.inviteHash)
    throw new AppError('FORBIDDEN', 'You are not an active member of this organization.');
  if (!BUYER_ROLES.has(member.role))
    throw new AppError('FORBIDDEN', 'Your role cannot place orders for this organization.');
  return member;
}

function countryGate(country: string | null) {
  if (!cardCountryAllowed(country))
    throw new AppError(
      'FORBIDDEN',
      country === null
        ? 'We could not confirm which country you are in, so cards cannot be ordered right now.'
        : 'Cards cannot be ordered from your region.',
    );
}

/** Cards each recipient already has in the email velocity window (keyed by the row's own email hash). */
/** Audit LIM-01: paid cards plus this org's own holds on each email; a stranger's public quotes never count here. */
async function recentCards(emails: string[], orgId: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const e of new Set(emails)) out.set(emailHashOf(e), await emailCardsToday(e, orgId));
  return out;
}

async function periodSpend(orgId: string, policy: NonNullable<Awaited<ReturnType<typeof getPolicy>>>) {
  return policy.budgetMicros != null && policy.budgetPeriod
    ? spentSince(orgId, periodStart(policy.budgetPeriod, new Date(batchSettings.now())))
    : 0n;
}

export type UploadResult = { batch: BatchRow; rows: RowReport[] };

/** Validates an upload and stores it as a `building` batch (re-uploading the same rows refreshes its report). */
export async function createBatch(
  input: Who & { raw: RawRow[]; country: string | null },
): Promise<UploadResult> {
  if (!batchesConfigured())
    throw new AppError('NO_CAPACITY', 'Bulk orders are not set up on this server yet.');
  countryGate(input.country);
  await activeBuyer(input.orgId, input.memberId);
  const policy = await getPolicy(input.orgId);
  if (!policy)
    throw new AppError('FORBIDDEN', 'This organization has no spending policy yet. An owner must set one.');
  const catalog = await getProvider().catalog();
  const emails = input.raw.map((r) =>
    String(r.recipient_email ?? '')
      .trim()
      .toLowerCase(),
  );
  const { rows, totalMicros } = validateRows(input.raw, {
    catalog,
    policy,
    spentInPeriodMicros: await periodSpend(input.orgId, policy),
    recentCardsByEmail: await recentCards(emails, input.orgId),
    cardsPerEmailDay: velocitySettings.limits().email.cards,
    regionAllowed: (region) => region === 'GLOBAL' || cardCountryAllowed(region),
    maxRows: batchSettings.maxRows(),
  });
  const csvHash = contentHash(rows);
  const ok = rows.filter((r) => r.ok).length;
  const db = getDb();
  const batch = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(batches)
      .where(and(eq(batches.orgId, input.orgId), eq(batches.csvHash, csvHash)))
      .for('update');
    if (existing && existing.status !== 'building') {
      const [paid] = await tx
        .select({ id: orders.id })
        .from(orders)
        .where(and(eq(orders.batchId, existing.id), eq(orders.status, 'review')))
        .limit(1);
      if (paid)
        throw new AppError(
          'CONFLICT',
          `These rows were already uploaded as batch ${existing.id}. A payment for it was received and is being checked by a person. Do not order these cards again: contact support with this batch id.`,
        );
      throw new AppError(
        'CONFLICT',
        `These rows were already uploaded as batch ${existing.id} (${existing.status.replace('_', ' ')}). If that batch can no longer be paid, change any memo in the file: that makes it a new file, and you can upload it again. If it is already paid, do not order it again unless you want the cards twice.`,
      );
    }
    const id = existing?.id ?? newId('bat');
    const values = {
      rows: rows.length,
      ok,
      failed: rows.length - ok,
      totalMicros,
      status: 'building' as const,
      updatedAt: new Date(),
    };
    let row: BatchRow;
    if (existing) {
      await tx.delete(batchRows).where(eq(batchRows.batchId, id));
      [row] = (await tx.update(batches).set(values).where(eq(batches.id, id)).returning()) as [BatchRow];
    } else
      [row] = (await tx
        .insert(batches)
        .values({ id, orgId: input.orgId, createdBy: input.memberId, csvHash, ...values })
        .returning()) as [BatchRow];
    await tx.insert(batchRows).values(
      rows.map((r) => ({
        batchId: id,
        rowNo: r.row,
        emailHash: r.emailHash,
        amountMicros: r.amountMicros,
        productId: r.productId.slice(0, 64) || null,
        memo: r.memo,
        costCenter: r.costCenter,
        region: r.region,
        status: r.ok ? ('pending' as const) : ('invalid' as const),
        error: r.reason,
        emailEnc: r.ok ? encryptEmail(r.email, id, r.row) : null,
      })),
    );
    return row;
  });
  return { batch, rows };
}

export async function getBatchRow(orgId: string, batchId: string): Promise<BatchRow> {
  if (!BATCH_ID.test(batchId)) throw new AppError('NOT_FOUND', 'Batch not found.');
  const [b] = await getDb()
    .select()
    .from(batches)
    .where(and(eq(batches.id, batchId), eq(batches.orgId, orgId)));
  if (!b) throw new AppError('NOT_FOUND', 'Batch not found.');
  return b;
}

/** An upload nobody paid keeps its recipients' emails for this many days (the Privacy Policy says the same number). */
export const UNPAID_EMAIL_DAYS = 30;

/**
 * Erases the emails of uploads left without a payment for UNPAID_EMAIL_DAYS and puts them back to `building`, so the
 * same file can be uploaded again (which stores the emails anew and restarts the clock). A batch with a payment built
 * is never touched: its rows gave their emails up when it was built. Returns how many uploads it cleared.
 */
export async function forgetUnpaidEmails(): Promise<number> {
  const cutoff = new Date(batchSettings.now() - UNPAID_EMAIL_DAYS * 86_400_000);
  return getDb().transaction(async (tx) => {
    const holding = tx
      .select({ id: batchRows.batchId })
      .from(batchRows)
      .where(and(isNotNull(batchRows.emailEnc), lt(batchRows.createdAt, cutoff)));
    // the row lock orders this with a re-upload and with a payment being stored (both write the batch row)
    const old = await tx
      .select({ id: batches.id })
      .from(batches)
      .where(and(isNull(batches.payHash), inArray(batches.id, holding)))
      .for('update', { skipLocked: true });
    if (old.length === 0) return 0;
    const ids = old.map((b) => b.id);
    // the age is read again under the lock: a re-upload that just finished has new rows
    const cleared = await tx
      .update(batchRows)
      .set({ emailEnc: null })
      .where(
        and(inArray(batchRows.batchId, ids), isNotNull(batchRows.emailEnc), lt(batchRows.createdAt, cutoff)),
      )
      .returning({ id: batchRows.batchId });
    const done = [...new Set(cleared.map((r) => r.id))];
    if (done.length > 0)
      await tx
        .update(batches)
        .set({ status: 'building', approvalRequestId: null, updatedAt: new Date() })
        .where(inArray(batches.id, done));
    return done.length;
  });
}

const rowsOf = (batchId: string) =>
  getDb().select().from(batchRows).where(eq(batchRows.batchId, batchId)).orderBy(asc(batchRows.rowNo));

async function decideBatch(orgId: string, memberId: string, rows: BatchRowRow[]) {
  const policy = await getPolicy(orgId);
  const member = await activeBuyer(orgId, memberId);
  const approvers = (await approverCount(orgId)) - (member.role === 'owner' ? 1 : 0);
  return evaluatePolicy(
    policy,
    {
      kind: 'batch',
      items: rows.map((r) => ({
        productId: r.productId ?? '',
        region: r.region,
        amountMicros: r.amountMicros,
      })),
      memo: rows.every((r) => r.memo) ? 'every row' : null,
      costCenter: rows.every((r) => r.costCenter) ? 'every row' : null,
    },
    {
      spentInPeriodMicros: policy ? await periodSpend(orgId, policy) : 0n,
      approverCount: Math.max(0, approvers),
    },
  );
}

const subjectOf = (b: BatchRow) =>
  batchSubjectHash({ orgId: b.orgId, batchId: b.id, csvHash: b.csvHash, totalMicros: b.totalMicros });

export type ApprovalAnswer =
  | { decision: 'allow'; batch: BatchRow }
  | {
      decision: 'needs_approval';
      batch: BatchRow;
      approvalRequestId: string;
      subjectHash: string;
      threshold: number;
      approvers: number;
      expiresAt: Date;
    };

/** Runs the policy on the whole batch: allowed (pay next), or an approval request bound to the batch hash. */
export async function requestApproval(input: Who & { batchId: string }): Promise<ApprovalAnswer> {
  const b = await getBatchRow(input.orgId, input.batchId);
  if (b.failed > 0)
    throw new AppError(
      'CONFLICT',
      `${b.failed} row${b.failed === 1 ? ' is' : 's are'} not valid. Fix ${b.failed === 1 ? 'it' : 'them'} and upload the file again.`,
    );
  if (b.status !== 'building' && b.status !== 'awaiting_approval')
    throw new AppError('CONFLICT', `This batch is already ${b.status.replace('_', ' ')}.`);
  if (b.status === 'awaiting_approval' && b.approvalRequestId) {
    const [r] = await getDb()
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.id, b.approvalRequestId));
    const status = r ? liveStatus(r) : 'expired';
    if (r && (status === 'pending' || status === 'approved'))
      return {
        decision: 'needs_approval',
        batch: b,
        approvalRequestId: r.id,
        subjectHash: r.subjectHash,
        threshold: r.threshold,
        approvers: Math.max(0, (await approverCount(b.orgId)) - 1),
        expiresAt: r.expiresAt,
      };
  }
  const rows = await rowsOf(b.id);
  if (rows.some((r) => !r.emailEnc))
    throw new AppError(
      'CONFLICT',
      `This upload was not paid within ${UNPAID_EMAIL_DAYS} days, so its email addresses were deleted. Upload the file again.`,
    );
  const d = await decideBatch(input.orgId, input.memberId, rows);
  if (d.decision === 'refuse') throw new AppError('FORBIDDEN', d.reason);
  if (d.decision === 'allow') {
    const [row] = await getDb()
      .update(batches)
      .set({ status: 'awaiting_payment', updatedAt: new Date() })
      .where(eq(batches.id, b.id))
      .returning();
    return { decision: 'allow', batch: row as BatchRow };
  }
  const subjectHash = subjectOf(b);
  const req = await createApprovalRequest({
    orgId: b.orgId,
    kind: 'batch',
    subjectHash,
    requestedBy: input.memberId,
    totalMicros: b.totalMicros,
    threshold: d.n,
    summary: { batchId: b.id, rows: b.rows, totalMicros: b.totalMicros.toString(), csvHash: b.csvHash },
    batchId: b.id,
  });
  const [row] = await getDb()
    .update(batches)
    .set({ status: 'awaiting_approval', approvalRequestId: req.id, updatedAt: new Date() })
    .where(eq(batches.id, b.id))
    .returning();
  return {
    decision: 'needs_approval',
    batch: row as BatchRow,
    approvalRequestId: req.id,
    subjectHash,
    threshold: d.n,
    approvers: d.m,
    expiresAt: req.expiresAt,
  };
}

export type PaymentRow = {
  row: number;
  orderId: string;
  productId: string;
  amountMicros: string;
  /** The Relay deposit id (bytes32) this row's depositErc20 carries. */
  depositId: Hex;
  /** USDG micros into the Relay depository for this row. */
  amountIn: string;
  kestrelFeeMicros: string;
  providerFeeMicros: string;
};

export type BatchPayment = {
  batchId: string;
  status: BatchStatus;
  payer: string;
  lockedUntil: number;
  batchHash: Hex;
  calls: { to: `0x${string}`; data: Hex; value: string }[];
  /** USDG micros leaving the payer: every deposit plus the one fee transfer. */
  total: string;
  fee: string;
  /** What decodeBulkBatch checks each deposit against, in call order. */
  rows: PaymentRow[];
  cardMicros: string;
};

type BuiltRow = PaymentRow & {
  rowNo: number;
  depository: `0x${string}`;
  deposit: { to: `0x${string}`; data: Hex; value: string };
  amountInN: bigint;
  feeN: bigint;
  /** What this row's invoice charges, USD micros (a two-step Provider: the issue invoice only). */
  owedMicros: bigint;
  maxInMicros: bigint;
  relayRequestId: string;
  invoiceId: string;
  invoiceExpiresAt: Date;
  emailHash: string;
  /** In memory only, for the card link row written in the same transaction. */
  email: string;
  memo: string | null;
  costCenter: string | null;
  amountN: bigint;
};

/**
 * Builds the ONE payment for an approved (or approval-free) batch: a Provider invoice, a Relay quote and the quote guard
 * per row, then approvals per depository, every deposit and the summed fee, checked by decodeBulkBatch, and recorded
 * (every row's order, the batch payment, the spent approval) in one transaction before it is returned.
 */
export async function buildPayment(
  input: Who & {
    batchId: string;
    buyer: `0x${string}`;
    atomic: boolean;
    country: string | null;
    /** The client IP (its IPv4 address or IPv6 /64 is a velocity window). */
    ip?: string | null;
  },
): Promise<BatchPayment> {
  if (!batchesConfigured())
    throw new AppError('NO_CAPACITY', 'Bulk orders are not set up on this server yet.');
  countryGate(input.country);
  const feeSafe = checkoutSettings.feeSafe();
  if (!feeSafe) throw new AppError('NO_CAPACITY', 'Checkout is not open yet.');
  const b0 = await getBatchRow(input.orgId, input.batchId);
  if (b0.payHash)
    throw new AppError('CONFLICT', 'This batch already has a payment. Pay that one; do not pay again.');
  if (b0.status !== 'awaiting_payment' && b0.status !== 'awaiting_approval')
    throw new AppError(
      'CONFLICT',
      b0.status === 'building'
        ? 'Ask for approval of this batch first.'
        : `This batch is ${b0.status.replace('_', ' ')}.`,
    );
  if (b0.rows > 1 && !input.atomic)
    throw new AppError(
      'VALIDATION',
      `This wallet cannot send several calls as one batch, so it cannot pay ${b0.rows} cards at once. Use a wallet that supports batched calls (EIP-5792) or a passkey account, or order the cards one by one.`,
    );
  if (await isSanctioned(input.buyer))
    throw new AppError('FORBIDDEN', 'This wallet cannot be used to order cards.');
  const redis = getRedis();
  const token = randomBytes(16).toString('hex');
  if ((await redis.set(orgLockKey(input.orgId), token, 'PX', batchSettings.lockMs, 'NX')) !== 'OK')
    throw new AppError(
      'CONFLICT',
      'Another order for this organization is being built. Try again in a moment.',
    );
  let hold: VelocityHold | undefined;
  let unusedIssues: (() => Promise<void>) | undefined;
  const progress = { invoices: 0 };
  try {
    const b = await getBatchRow(input.orgId, input.batchId);
    if (b.payHash)
      throw new AppError('CONFLICT', 'This batch already has a payment. Pay that one; do not pay again.');
    const rows = await rowsOf(b.id);
    if (rows.length !== b.rows || rows.some((r) => r.status !== 'pending' || !r.emailEnc))
      throw new AppError('CONFLICT', 'This batch has rows that cannot be ordered. Upload the file again.');
    const d = await decideBatch(input.orgId, input.memberId, rows);
    if (d.decision === 'refuse') throw new AppError('FORBIDDEN', d.reason);
    let approvalId: string | null = null;
    if (d.decision === 'needs_approval') {
      const [r] = b.approvalRequestId
        ? await getDb().select().from(approvalRequests).where(eq(approvalRequests.id, b.approvalRequestId))
        : [];
      if (!r) throw new AppError('FORBIDDEN', `This batch needs ${d.n} approvals. Ask for approval first.`);
      // audit ACC-01: approvals count only while their approvers are still owners or approvers, and against the
      // policy as it is now
      const { status } = await standingStatus(r, new Date(batchSettings.now()));
      if (status === 'pending')
        throw new AppError('FORBIDDEN', `This batch is waiting for approvers (${r.threshold} needed).`);
      if (status !== 'approved')
        throw new AppError('FORBIDDEN', `The approval request is ${status}. Ask again.`);
      if (d.n > r.threshold)
        throw new AppError(
          'FORBIDDEN',
          `The policy now needs ${d.n} approvals and this batch was approved for ${r.threshold}. Ask for approval again.`,
        );
      if (r.kind !== 'batch' || r.batchId !== b.id || r.subjectHash !== subjectOf(b))
        throw new AppError(
          'FORBIDDEN',
          'This batch is not the one that was approved. Ask for approval again.',
        );
      approvalId = r.id;
    }
    // r1b-ops-04: every row is reserved on the buyer wallet, the network, the org and its recipient email, in one
    // atomic step, BEFORE any Provider or Relay call; a batch over any daily limit is refused whole
    hold = await reserveCards({
      buyer: input.buyer,
      ip: input.ip ?? null,
      orgId: input.orgId,
      cards: rows.map((r) => ({
        micros: r.amountMicros,
        email: decryptEmail(r.emailEnc as string, b.id, r.rowNo),
      })),
    });
    // a Provider with a cards-per-day limit takes the whole batch or none of it, before the first invoice
    const orderIds = rows.map(() => newId('ord'));
    const provider = getProvider();
    unusedIssues = await provider.holdIssues?.(
      orderIds,
      await issueClient({ buyer: input.buyer, ip: input.ip ?? null, orgId: input.orgId }),
    );
    const built = await buildRows(b, rows, orderIds, input.buyer, progress);
    return await recordPayment(b, built, { ...input, feeSafe, approvalId, hold });
  } catch (error) {
    if (hold && progress.invoices === 0) await hold.release();
    await unusedIssues?.().catch(() => undefined);
    const daily = dailyLimitError(error, b0.rows);
    if (daily) throw daily;
    if (error instanceof QuoteRefused || error instanceof DecodeRefused)
      throw new AppError(
        'UPSTREAM_UNAVAILABLE',
        'The payment route did not pass our checks. Please try again.',
      );
    if (error instanceof ProviderError)
      throw new AppError(
        error.outcome === 'rejected' ? 'VALIDATION' : 'UPSTREAM_UNAVAILABLE',
        error.outcome === 'rejected'
          ? 'The card provider refused a card in this batch.'
          : 'The card provider is unavailable.',
      );
    throw error;
  } finally {
    await redis.eval(UNLOCK, 1, orgLockKey(input.orgId), token).catch(() => undefined);
  }
}

async function buildRows(
  b: BatchRow,
  rows: BatchRowRow[],
  orderIds: string[],
  buyer: `0x${string}`,
  progress: { invoices: number },
): Promise<BuiltRow[]> {
  const provider = getProvider();
  const twoStep = provider.faceValue === 'topup';
  const now = batchSettings.now();
  const out: BuiltRow[] = [];
  for (const [i, r] of rows.entries()) {
    const orderId = orderIds[i] as string;
    const productId = r.productId as string;
    const email = decryptEmail(r.emailEnc as string, b.id, r.rowNo);
    const quote = await provider.quote(productId, r.amountMicros);
    if (twoStep && !quote.legs) throw new ProviderError('unknown', 'invalid_response', 'NO_LEGS');
    progress.invoices++;
    const invoice = await provider.createInvoice({
      productId,
      amountMicros: r.amountMicros,
      recipientEmail: email,
      memo: r.memo ?? undefined,
      idemKey: orderId,
    });
    if (invoice.expiresAt.getTime() - now < config.MIN_INVOICE_LEFT_SEC * 1000)
      throw new AppError('CONFLICT', 'A card invoice expires too soon. Please start the payment again.');
    // two-step: this payment is the issue invoice only, as in checkout/service.ts; the face value is a second payment
    const owedMicros = twoStep ? invoiceMicros(invoice) : quote.wholesaleMicros;
    if (twoStep && owedMicros > (quote.legs?.issueMicros ?? 0n) + 1_000_000n)
      throw new ProviderError('rejected', 'validation', 'INVOICE_ABOVE_QUOTE');
    const maxInMicros = relayCap(owedMicros);
    const relayQuote = await quoteInvoicePay({
      user: buyer,
      recipient: invoice.payAddress,
      destChainId: invoice.payChain,
      destCurrency: invoice.payToken,
      outUnits: invoice.payAmount,
      payWith: 'USDG',
    });
    const checked = assertQuoteIsSafe(relayQuote, {
      buyer,
      originChainId: 4663,
      originCurrency: config.USDG_ADDRESS,
      recipient: invoice.payAddress,
      destChainId: invoice.payChain,
      destCurrency: invoice.payToken,
      outUnits: invoice.payAmount,
      maxIn: maxInMicros,
      allowedTargets: config.RELAY_ALLOWED_TARGETS,
    });
    const dep = decodeFunctionData({ abi: depositoryAbi, data: checked.deposit.data });
    if (dep.functionName !== 'depositErc20') throw new DecodeRefused('not a USDG deposit');
    const depositId = (dep.args as readonly [string, string, bigint, Hex])[3].toLowerCase() as Hex;
    const fee = kestrelFee(r.amountMicros, config.KESTREL_FEE_BPS);
    out.push({
      row: r.rowNo,
      rowNo: r.rowNo,
      orderId,
      productId,
      amountMicros: r.amountMicros.toString(),
      amountN: r.amountMicros,
      depositId,
      amountIn: checked.amountIn.toString(),
      amountInN: checked.amountIn,
      kestrelFeeMicros: fee.toString(),
      feeN: fee,
      providerFeeMicros: (twoStep ? owedMicros : quote.feeMicros).toString(),
      depository: checked.depository,
      deposit: { to: checked.deposit.to, data: checked.deposit.data, value: '0' },
      owedMicros,
      maxInMicros,
      relayRequestId: checked.requestId,
      invoiceId: invoice.invoiceId,
      invoiceExpiresAt: invoice.expiresAt,
      emailHash: r.emailHash,
      email,
      memo: r.memo,
      costCenter: r.costCenter,
    });
  }
  return out;
}

/** approve(depository, sum) per depository (first seen first), every deposit in row order, one fee transfer. */
export function bulkCalls(
  rows: { depository: `0x${string}`; amountIn: bigint; deposit: { to: `0x${string}`; data: Hex } }[],
  fee: bigint,
  feeSafe: `0x${string}`,
): Call[] {
  const usdg = config.USDG_ADDRESS as `0x${string}`;
  const sums = new Map<`0x${string}`, bigint>();
  for (const r of rows) sums.set(r.depository, (sums.get(r.depository) ?? 0n) + r.amountIn);
  const calls: Call[] = [...sums].map(([spender, amount]) => ({
    to: usdg,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
    value: 0n,
  }));
  for (const r of rows) calls.push({ to: r.deposit.to, data: r.deposit.data, value: 0n });
  if (fee > 0n)
    calls.push({
      to: usdg,
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [feeSafe, fee] }),
      value: 0n,
    });
  return calls;
}

async function recordPayment(
  b: BatchRow,
  built: BuiltRow[],
  p: Who & { buyer: `0x${string}`; feeSafe: string; approvalId: string | null; hold: VelocityHold },
): Promise<BatchPayment> {
  const now = batchSettings.now();
  const fee = built.reduce((s, r) => s + r.feeN, 0n);
  const deposits = built.reduce((s, r) => s + r.amountInN, 0n);
  const total = deposits + fee;
  const calls = bulkCalls(
    built.map((r) => ({ depository: r.depository, amountIn: r.amountInN, deposit: r.deposit })),
    fee,
    p.feeSafe as `0x${string}`,
  );
  // the server runs the same check the site runs before the prompt
  decodeBulkBatch(
    calls,
    {
      buyer: p.buyer,
      usdg: config.USDG_ADDRESS,
      depositories: config.RELAY_ALLOWED_TARGETS,
      feeSafe: p.feeSafe,
    },
    total,
    { rows: built.map((r) => ({ depositId: r.depositId, amount: r.amountInN })), fee },
  );
  const hash = batchHash(calls);
  const earliestInvoice = Math.min(...built.map((r) => r.invoiceExpiresAt.getTime()));
  const lockedUntil = Math.min(
    now + config.PRICE_LOCK_SEC * 1000,
    earliestInvoice - config.MIN_INVOICE_LEFT_SEC * 1000,
  );
  const wireCalls = calls.map((c) => ({ to: c.to, data: c.data, value: c.value.toString() }));
  // every row counted (wallet, network, org, email) before anything is stored; an expired reservation refuses here
  await p.hold.commit(
    built.map((r) => r.orderId),
    built.map((r) => r.invoiceExpiresAt.getTime()),
  );
  await getDb().transaction(async (tx) => {
    // one payment per batch: the conditional update is the lock
    const claimed = await tx
      .update(batches)
      .set({
        status: 'awaiting_payment',
        payer: p.buyer.toLowerCase(),
        payHash: hash,
        payCalls: wireCalls,
        payTotal: total,
        payFee: fee,
        payLockedUntil: new Date(lockedUntil),
        updatedAt: new Date(),
      })
      .where(and(eq(batches.id, b.id), sql`${batches.payHash} is null`))
      .returning({ id: batches.id });
    if (claimed.length !== 1)
      throw new AppError('CONFLICT', 'This batch already has a payment. Do not pay again.');
    for (const r of built) {
      const inMicros = r.amountInN;
      await insertBatchOrder(tx, {
        orderId: r.orderId,
        batchId: b.id,
        payer: p.buyer,
        productId: r.productId,
        amountMicros: r.amountN,
        providerFeeMicros: BigInt(r.providerFeeMicros),
        relayFeeMicros: inMicros > r.owedMicros ? inMicros - r.owedMicros : 0n,
        kestrelFeeMicros: r.feeN,
        amountIn: inMicros,
        maxTotalMicros: r.maxInMicros + r.feeN,
        relayRequestId: r.relayRequestId,
        invoiceId: r.invoiceId,
        invoiceExpiresAt: r.invoiceExpiresAt,
        lockedUntil: new Date(lockedUntil),
        recipientEmailHash: r.emailHash,
        batchHash: hash,
        deposit: r.deposit,
        feeSafe: p.feeSafe,
        // two-step card Provider: each row's card is issued at 0 and topped up by the row's own second payment (its
        // Kestrel fee was paid here, in the batch, so that payment carries no fee)
        topupRequired: getProvider().faceValue === 'topup',
        createdAt: new Date(now),
      });
      await saveRecipient(r.orderId, r.email, tx);
      await linkOrgOrder(tx, {
        orderId: r.orderId,
        orgId: b.orgId,
        memberId: p.memberId,
        amountMicros: r.amountN,
        memo: r.memo,
        costCenter: r.costCenter,
        approvalRequestId: p.approvalId,
      });
      await tx
        .update(batchRows)
        .set({ orderId: r.orderId, status: 'invoiced', emailEnc: null })
        .where(and(eq(batchRows.batchId, b.id), eq(batchRows.rowNo, r.rowNo)));
    }
    if (p.approvalId) {
      // audit Info (fe39822): approvals were counted before the Provider calls; count them again here, under the
      // request's row lock, so an approver removed or demoted meanwhile no longer carries this batch
      const [held] = await tx.execute(
        sql`select id from approval_requests where id = ${p.approvalId} and org_id = ${b.orgId} for update`,
      );
      const [ar] = held
        ? await tx.select().from(approvalRequests).where(eq(approvalRequests.id, p.approvalId))
        : [];
      if (!ar || (await liveApprovalCount(ar, tx)) < ar.threshold)
        throw new AppError(
          'CONFLICT',
          'The approval for this batch is no longer valid (an approver left or changed role). Ask for approval again.',
        );
      const spent = await tx
        .update(approvalRequests)
        .set({ status: 'used', usedAt: new Date(now) })
        .where(
          and(
            eq(approvalRequests.id, p.approvalId),
            eq(approvalRequests.status, 'approved'),
            eq(approvalRequests.batchId, b.id),
            eq(approvalRequests.subjectHash, subjectOf(b)),
          ),
        )
        .returning({ id: approvalRequests.id });
      if (spent.length !== 1)
        throw new AppError('CONFLICT', 'The approval for this batch is no longer valid.');
    }
  });
  return {
    batchId: b.id,
    status: 'awaiting_payment',
    payer: p.buyer.toLowerCase(),
    lockedUntil,
    batchHash: hash,
    calls: wireCalls,
    total: total.toString(),
    fee: fee.toString(),
    cardMicros: built.reduce((s, r) => s + r.amountN, 0n).toString(),
    rows: built.map(
      ({
        row,
        orderId,
        productId,
        amountMicros,
        depositId,
        amountIn,
        kestrelFeeMicros,
        providerFeeMicros,
      }) => ({
        row,
        orderId,
        productId,
        amountMicros,
        depositId,
        amountIn,
        kestrelFeeMicros,
        providerFeeMicros,
      }),
    ),
  };
}

/** The stored payment of a batch (what /pay returned), or null before it is built. */
export async function paymentOf(b: BatchRow): Promise<BatchPayment | null> {
  if (!b.payHash || !b.payCalls || b.payTotal === null || b.payFee === null || !b.payer) return null;
  const rows = await getDb()
    .select({
      row: batchRows.rowNo,
      orderId: orders.id,
      productId: orders.productId,
      amountMicros: orders.amountMicros,
      amountIn: orders.amountIn,
      kestrelFeeMicros: orders.kestrelFeeMicros,
      providerFeeMicros: orders.providerFeeMicros,
      calls: builtOps.calls,
    })
    .from(batchRows)
    .innerJoin(orders, eq(orders.id, batchRows.orderId))
    .innerJoin(builtOps, eq(builtOps.orderId, orders.id))
    .where(eq(batchRows.batchId, b.id))
    .orderBy(asc(batchRows.rowNo));
  return {
    batchId: b.id,
    status: b.status,
    payer: b.payer,
    lockedUntil: b.payLockedUntil?.getTime() ?? 0,
    batchHash: b.payHash as Hex,
    calls: b.payCalls as BatchPayment['calls'],
    total: b.payTotal.toString(),
    fee: b.payFee.toString(),
    cardMicros: rows.reduce((s, r) => s + r.amountMicros, 0n).toString(),
    rows: rows.map((r) => {
      const call = (r.calls as { data: Hex }[])[0] as { data: Hex };
      const d = decodeFunctionData({ abi: depositoryAbi, data: call.data });
      return {
        row: r.row,
        orderId: r.orderId,
        productId: r.productId,
        amountMicros: r.amountMicros.toString(),
        depositId: (d.args as readonly unknown[])[3] as Hex,
        amountIn: r.amountIn.toString(),
        kestrelFeeMicros: r.kestrelFeeMicros.toString(),
        providerFeeMicros: r.providerFeeMicros.toString(),
      };
    }),
  };
}

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

/**
 * Records the payer's transaction for the batch: ONE hash (the atomic batch or the user operation bundle); a 1-row
 * batch sent call by call may send two (deposit, then fee). The same hash again is a no-op; another one is refused
 * unless the first reverted or failed the landed check. Every row's landed check is queued by the caller.
 */
/**
 * Records the transaction hash(es) a client reports for a batch payment. They are hints only (security review
 * r1b-money-02): stored, bounded and rate limited, never exclusive; the worker reads them first and then searches the
 * chain for every row's deposit id itself, so a wrong or junk hash cannot hold or change the batch's outcome.
 */
export async function submitBatchPayment(
  orgId: string,
  batchId: string,
  txHashes: string[],
  /** MON-L3: who reports (the member or API key member); hints are kept per source. */
  source = '',
): Promise<{ batchId: string; txHashes: string[]; duplicate: boolean; stored: boolean; orderIds: string[] }> {
  const hashes = txHashes.map((h) => {
    if (!TX_HASH.test(h)) throw new AppError('VALIDATION', 'Bad transaction hash.');
    return h.toLowerCase();
  });
  if (hashes.length === 0 || hashes.length > 2 || new Set(hashes).size !== hashes.length)
    throw new AppError('VALIDATION', 'Send the one transaction hash that paid the batch.');
  const [b] = await getDb()
    .select()
    .from(batches)
    .where(and(eq(batches.id, batchId), eq(batches.orgId, orgId)));
  if (!b || !BATCH_ID.test(batchId)) throw new AppError('NOT_FOUND', 'Batch not found.');
  if (!b.payHash) throw new AppError('CONFLICT', 'This batch has no payment yet. Build the payment first.');
  const ids = (await getDb().select({ id: orders.id }).from(orders).where(eq(orders.batchId, b.id))).map(
    (o) => o.id,
  );
  const before = new Set(
    (await liveHints({ batchId: b.id })).filter((h) => h.source === source).map((h) => h.txHash),
  );
  const duplicate = hashes.every((h) => before.has(h));
  const waiting = await getDb()
    .select({ status: orders.status })
    .from(orders)
    .where(and(eq(orders.batchId, b.id), inArray(orders.status, ['built', 'expired'])));
  // rows that expired: the payment may have been mined since, so a hash is read again (orders/late.ts)
  const late = waiting.some((o) => o.status === 'expired');
  // MON-L3: the member who created the batch has reserved hint slots and its own budget
  const own = b.createdBy ?? null;
  if (
    (duplicate && !late) ||
    waiting.length === 0 ||
    !(await hintBudget(`batch:${b.id}`, source, !!own && own === source))
  )
    return { batchId: b.id, txHashes: hashes, duplicate, stored: false, orderIds: ids };
  const kept = new Set(await addHints({ batchId: b.id }, hashes, { source, own }));
  if (!hashes.every((h) => kept.has(h)))
    return { batchId: b.id, txHashes: hashes, duplicate, stored: false, orderIds: ids };
  if (late)
    await setHintState(
      { batchId: b.id },
      hashes.filter((h) => !before.has(h)),
      'new',
    );
  await getDb()
    .update(batches)
    .set({ paySubmittedAt: b.paySubmittedAt ?? new Date(), updatedAt: new Date() })
    .where(eq(batches.id, b.id));
  return { batchId: b.id, txHashes: hashes, duplicate, stored: true, orderIds: ids };
}

export async function listBatches(orgId: string, opts: { limit: number; before: Date | null }) {
  return getDb()
    .select()
    .from(batches)
    .where(and(eq(batches.orgId, orgId), opts.before ? lt(batches.createdAt, opts.before) : undefined))
    .orderBy(desc(batches.createdAt))
    .limit(opts.limit);
}

export type RowState =
  | 'invalid'
  | 'ready'
  | 'awaiting_payment'
  | 'paid'
  | 'delivering'
  | 'delivered'
  | 'review'
  | 'failed';

export type RowView = {
  row: number;
  productId: string | null;
  amountUsd: string;
  region: string | null;
  memo: string | null;
  costCenter: string | null;
  ok: boolean;
  reason: string | null;
  status: RowState;
  orderId: string | null;
  orderStatus: string | null;
  last4: string | null;
  supportId: string | null;
};

/** The state of one row for the report and the roll-up. Terminal: invalid, delivered, failed. */
export function rowState(
  o: { status: string; supportId: string | null } | null,
  card: { status: string } | null,
  valid: boolean,
): RowState {
  if (!valid) return 'invalid';
  if (!o) return 'ready';
  switch (o.status) {
    case 'built':
      return 'awaiting_payment';
    case 'landed':
      return 'paid';
    case 'bridged':
    case 'paid':
      return 'delivering';
    case 'review':
      return 'review';
    case 'expired':
    case 'refunded':
    // unused status (no transition reaches it; kept for the database enum)
    case 'unfunded':
      return 'failed';
    case 'fulfilled':
      if (!card || card.status === 'pending') return 'delivering';
      return card.status === 'delivered' || card.status === 'activated' ? 'delivered' : 'failed';
    default:
      return 'delivering';
  }
}

export async function rowViews(batchId: string): Promise<RowView[]> {
  const rows = await getDb()
    .select({
      r: batchRows,
      orderStatus: orders.status,
      supportId: orders.supportId,
      cardStatus: cards.status,
      last4: cards.last4,
    })
    .from(batchRows)
    .leftJoin(orders, eq(orders.id, batchRows.orderId))
    .leftJoin(cards, eq(cards.orderId, batchRows.orderId))
    .where(eq(batchRows.batchId, batchId))
    .orderBy(asc(batchRows.rowNo));
  return rows.map(({ r, orderStatus, supportId, cardStatus, last4 }) => {
    const valid = r.status !== 'invalid';
    return {
      row: r.rowNo,
      productId: r.productId,
      amountUsd: fromMicros(r.amountMicros),
      region: r.region,
      memo: r.memo,
      costCenter: r.costCenter,
      ok: valid,
      reason: r.error,
      status: rowState(
        orderStatus ? { status: orderStatus, supportId } : null,
        cardStatus ? { status: cardStatus } : null,
        valid,
      ),
      orderId: r.orderId,
      orderStatus: orderStatus ?? null,
      // the last 4 digits only once the card is delivered; never a card number or code
      last4: last4 && /^\d{4}$/.test(last4) ? last4 : null,
      supportId: supportId ?? null,
    };
  });
}

export function batchView(b: BatchRow) {
  return {
    batchId: b.id,
    status: b.status,
    rows: b.rows,
    ok: b.ok,
    failed: b.failed,
    totalUsd: fromMicros(b.totalMicros),
    totalMicros: b.totalMicros.toString(),
    csvHash: b.csvHash,
    approvalRequestId: b.approvalRequestId,
    payer: b.payer,
    payTxHash: b.payTxHash,
    payLockedUntil: b.payLockedUntil?.toISOString() ?? null,
    createdAt: b.createdAt.toISOString(),
    updatedAt: b.updatedAt.toISOString(),
    completedAt: b.completedAt?.toISOString() ?? null,
  };
}

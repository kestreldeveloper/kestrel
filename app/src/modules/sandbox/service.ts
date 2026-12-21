import { and, eq, like, lt } from 'drizzle-orm';
import { config, SANDBOX_CHAIN_ID } from '../../config';
import { getDb } from '../../db/client';
import { auditLog, cards, orders } from '../../db/schema';
import { isSandbox } from '../../lib/environment';
import { AppError } from '../../lib/errors';
import { kestrelFee } from '../checkout/service';
import { advanceOrder } from '../orders/advance';
import { syncCard } from '../orders/events';
import { getOrder, type OrderRow, StaleOrder, transition } from '../orders/repository';
import { emailHashOf } from '../orgs/approvals';
import { orgCheckoutGate } from '../orgs/gate';
import { getProvider } from '../provider';
import { mockControl } from '../provider/mock';

// Simulated orders for the developer sandbox. Robinhood Chain testnet has no Relay route and its USDG cannot be minted,
// so nobody can pay a real quote there. An order made here carries no calls, no Relay request and no transaction hash:
// its two chain steps (landed, bridged) are recorded as simulated, and everything after them is the normal code
// (advanceOrder reads the mock Provider, issues the card, sends the org webhooks). Every function refuses outside
// KESTREL_ENV=sandbox, and only an order made here can be moved here. No ledger entry is written: no money moved.

/** Marks an order made here, where a real one has its Relay request id (0x + 64 hex, so the two never mix). */
const SIMULATED = 'sandbox:';
const DETAIL = { simulated: true, note: 'sandbox: no chain payment was made' };

export const STEPS = ['pay', 'deliver', 'fail'] as const;
export type SandboxStep = (typeof STEPS)[number];

function assertSandbox(): void {
  if (!isSandbox()) throw new AppError('NOT_FOUND', 'Not found');
}

export type SandboxOrderInput = {
  orgId: string;
  memberId: string;
  buyer: `0x${string}`;
  productId: string;
  amountMicros: bigint;
  recipientEmail: string;
  memo?: string;
  costCenter?: string;
  approvalRequestId?: string;
};

/** Unpaid simulated orders past their invoice stop counting on the org's budget (the worker leaves them alone). */
async function expireUnpaid(orgId: string): Promise<void> {
  const stale = await getDb()
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.orgId, orgId),
        eq(orders.status, 'built'),
        like(orders.relayRequestId, `${SIMULATED}%`),
        lt(orders.invoiceExpiresAt, new Date()),
      ),
    )
    .limit(200);
  for (const o of stale) await expire(o.id).catch(ignoreStale);
}

const expire = (id: string) =>
  transition(id, 'built', 'expired', { actor: 'api', reason: 'invoice_expired', detail: DETAIL });
const ignoreStale = (e: unknown) => {
  if (!(e instanceof StaleOrder)) throw e;
};

/** Builds a simulated order under the org's real policy, budget and approvals, on a mock Provider invoice. */
export async function createSandboxOrder(i: SandboxOrderInput): Promise<OrderRow> {
  assertSandbox();
  const provider = getProvider();
  const product = (await provider.catalog()).find((p) => p.id === i.productId);
  if (!product) throw new AppError('VALIDATION', 'This card product does not exist.');
  if (i.amountMicros < product.minUsdMicros || i.amountMicros > product.maxUsdMicros)
    throw new AppError('VALIDATION', 'This card does not come in that amount.');
  await expireUnpaid(i.orgId);
  const hold = await orgCheckoutGate({ ...i, payWith: 'USDG' });
  try {
    const id = `ord_${crypto.randomUUID().replaceAll('-', '')}`;
    const quote = await provider.quote(i.productId, i.amountMicros);
    const invoice = await provider.createInvoice({
      productId: i.productId,
      amountMicros: i.amountMicros,
      recipientEmail: i.recipientEmail,
      idemKey: id,
    });
    const fee = kestrelFee(i.amountMicros, config.KESTREL_FEE_BPS);
    const total = quote.wholesaleMicros + fee;
    await getDb().transaction(async (tx) => {
      await tx.insert(orders).values({
        id,
        status: 'built',
        payerAddress: i.buyer.toLowerCase(),
        productId: i.productId,
        amountMicros: i.amountMicros,
        providerFeeMicros: quote.feeMicros,
        relayFeeMicros: 0n,
        kestrelFeeMicros: fee,
        payWith: 'USDG',
        amountIn: quote.wholesaleMicros,
        total,
        totalMicros: total,
        maxTotalMicros: total,
        originChain: SANDBOX_CHAIN_ID,
        originAsset: 'USDG',
        relayRequestId: `${SIMULATED}${id}`,
        providerInvoiceId: invoice.invoiceId,
        invoiceExpiresAt: invoice.expiresAt,
        lockedUntil: invoice.expiresAt,
        recipientEmailHash: emailHashOf(i.recipientEmail),
      });
      await tx.insert(auditLog).values({
        orderId: id,
        actor: 'api',
        action: 'built',
        fromStatus: null,
        toStatus: 'built',
        detail: DETAIL,
      });
    });
    await hold.commit({ orderId: id, amountMicros: i.amountMicros });
    return (await getOrder(id)) as OrderRow;
  } finally {
    await hold.release();
  }
}

/** The org's own simulated order; anything else (another org's, or an order not made here) is NOT_FOUND. */
export async function sandboxOrder(orgId: string, orderId: string): Promise<OrderRow> {
  assertSandbox();
  const o = await getOrder(orderId);
  if (o?.orgId !== orgId || !o.relayRequestId.startsWith(SIMULATED))
    throw new AppError('NOT_FOUND', 'Order not found.');
  return o;
}

/** built -> landed -> bridged in one commit, so the worker never sees a landed order with no Relay request. */
async function simulatePayment(o: OrderRow): Promise<void> {
  await getDb().transaction(async (tx) => {
    await transition(o.id, 'built', 'landed', { actor: 'api', detail: DETAIL }, tx);
    await transition(o.id, 'landed', 'bridged', { actor: 'api', detail: DETAIL }, tx);
  });
}

const cardOf = async (orderId: string) =>
  (await getDb().select().from(cards).where(eq(cards.orderId, orderId)))[0] ?? null;

/**
 * Moves a simulated order. pay: the payment arrives and the mock Provider issues the card (built -> fulfilled, webhook
 * order.paid). deliver: the card reaches its recipient (card.delivered). fail: before payment, the Provider fails a
 * paid invoice and the order goes to review (order.review); after it, the card fails (card.failed).
 */
export async function moveSandboxOrder(orgId: string, orderId: string, step: SandboxStep): Promise<OrderRow> {
  const o = await sandboxOrder(orgId, orderId);
  const refuse = (why: string): never => {
    throw new AppError('CONFLICT', why);
  };
  try {
    // a bridged order is one whose earlier call stopped between the two halves below: finish it
    const unpaid = o.status === 'built' || o.status === 'bridged';
    if (unpaid && step !== 'deliver') {
      const state = await getProvider().invoiceState(o.providerInvoiceId);
      if (o.status === 'built' && state === 'expired') {
        await expire(o.id);
        refuse('The invoice expired before it was paid. Create a new order.');
      }
      if (o.status === 'built') await simulatePayment(o);
      // after the move, so two calls at once cannot both reach the Provider
      if (state === 'open') {
        if (step === 'pay') await mockControl.markPaid(o.providerInvoiceId);
        else await mockControl.failInvoice(o.providerInvoiceId);
      }
      await advanceOrder(o.id);
    } else if (step === 'pay') {
      refuse(`This order is ${o.status}: it can be paid only once, while it is built.`);
    } else {
      const card = await cardOf(o.id);
      if (!card) return refuse('This order has no card yet: move it with "pay" first.');
      if (card.status !== 'pending') refuse(`This card is already ${card.status}.`);
      if (step === 'deliver') await mockControl.deliver(card.providerCardId);
      else await mockControl.failCard(card.providerCardId);
      await syncCard(card.providerCardId);
    }
  } catch (e) {
    if (e instanceof StaleOrder) refuse('Another call moved this order first. Read it again.');
    throw e;
  }
  return sandboxOrder(orgId, orderId);
}

export async function sandboxView(o: OrderRow) {
  const card = await cardOf(o.id);
  return {
    orderId: o.id,
    simulated: true as const,
    status: o.status,
    productId: o.productId,
    fees: {
      cardMicros: o.amountMicros.toString(),
      providerFeeMicros: o.providerFeeMicros.toString(),
      relayFeeMicros: o.relayFeeMicros.toString(),
      kestrelFeeMicros: o.kestrelFeeMicros.toString(),
      totalMicros: o.totalMicros.toString(),
    },
    invoiceExpiresAt: o.invoiceExpiresAt.toISOString(),
    card: card ? { status: card.status, last4: card.last4 } : null,
    reviewReason: o.reviewReason,
    supportId: o.supportId,
    createdAt: o.createdAt.toISOString(),
  };
}

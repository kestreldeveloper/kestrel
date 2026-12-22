// Every way out of `review` for the two-step card Provider and for an ETH order Relay refunded (delta review, B1 and the
// low findings around it). Two-step mock Provider, the fork run's Relay stand-in, a fake chain; no network.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { and, eq, sql } from 'drizzle-orm';
import { type Hex, keccak256, toHex } from 'viem';
import { installRelayMock, type RelayMock } from '../../../scripts/fork-run/relay-mock';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { auditLog, cards, ledgerEntries, type OrderStatus, orders, refunds } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { createCardTopup, feeCredit } from '../checkout/card-topup';
import { checkoutSettings, createCheckout } from '../checkout/service';
import { mockControl, mockProvider, twoStepMockProvider } from '../provider/mock';
import { type CardProvider, ProviderError } from '../provider/types';
import { runReconcile } from '../settlement/reconcile';
import { advanceOrder, orderDeps, orderSettings } from './advance';
import { markDelivered, refundEvidence } from './owner';
import { insertClaims } from './payments';
import { provenRefund } from './refund';
import * as relayRefund from './relay-refund';
import { getOrder, type OrderRow, postLedger, recordOwnerDelivered, transition } from './repository';
import { assertTransition, TRANSITIONS } from './states';

const FEE_SAFE = '0x3333333333333333333333333333333333333333';
const BUYER = '0x1111111111111111111111111111111111111111' as Hex;
const OTHER = '0x4444444444444444444444444444444444444444' as Hex;
const SOLVER = '0xf70da97812cb96acdf810712aa562db8dfa3dbef' as Hex;
const FACE = 50_000_000n;
const hash32 = (s: string) => keccak256(toHex(s));

let relay: RelayMock;
let now = () => Date.now();
let relayState = 'success';
let provider: CardProvider = twoStepMockProvider;
const alerts: { key: string; level: string }[] = [];
const saved = {
  checkout: { ...checkoutSettings },
  deps: { ...orderDeps },
  settings: { ...orderSettings },
  relay: { ...relayRefund.relayRefundDeps },
};
const txs = new Map<string, { from: Hex; to: Hex | null; value: bigint; input: Hex; chainId: number }>();
const mined = new Map<string, { status: 'success' | 'reverted'; blockNumber: bigint }>();

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE payment_claims, payment_hints, audit_log, refunds, receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
  );
  const redis = getRedis();
  for (const p of ['checkout:*', 'provider:*', 'fraud:vel:*', 'kestrel:*', 'relay:*', 'upstream:*', 'rl:*']) {
    const keys = await redis.keys(p);
    if (keys.length) await redis.del(...keys);
  }
  relay = installRelayMock(async () => 300_000_000_000n, config.USDG_ADDRESS);
  now = () => Date.now();
  relayState = 'success';
  provider = twoStepMockProvider;
  alerts.length = 0;
  txs.clear();
  mined.clear();
  checkoutSettings.feeSafe = () => FEE_SAFE;
  checkoutSettings.provider = () => provider;
  checkoutSettings.now = () => now();
  orderSettings.feeSafe = () => FEE_SAFE;
  orderDeps.provider = () => provider;
  orderDeps.now = () => now();
  orderDeps.relayStatus = (async () => relayState) as typeof orderDeps.relayStatus;
  orderDeps.alert = async (key, level) => {
    alerts.push({ key, level });
    return true;
  };
  orderDeps.logs = () => ({ getBlockNumber: async () => 100n, getLogs: async () => [] });
  orderDeps.receipts = () => ({
    getTransactionReceipt: async ({ hash }) => {
      const r = mined.get(hash);
      if (!r) throw new Error('TransactionReceiptNotFoundError');
      return { ...r, logs: [] };
    },
    getTransaction: async ({ hash }) => {
      const t = txs.get(hash);
      if (!t) throw new Error('TransactionNotFoundError');
      return t;
    },
  });
});
afterEach(() => {
  relay.restore();
  Object.assign(checkoutSettings, saved.checkout);
  Object.assign(orderDeps, saved.deps);
  Object.assign(orderSettings, saved.settings);
  Object.assign(relayRefund.relayRefundDeps, saved.relay);
});
afterAll(closeRedis);
afterAll(closeDb);

const req = { buyer: BUYER, productId: 'visa-us-virtual', amountMicros: FACE, recipientEmail: 'a@b.co' };
const status = async (id: string) => (await getOrder(id))?.status;
const auditOf = (id: string) => getDb().select().from(auditLog).where(eq(auditLog.orderId, id));

/** Lands an order with its claims and postings, then walks it on as the worker would (bridge posted on the way). */
async function walk(id: string, path: OrderStatus[], reason?: string): Promise<OrderRow> {
  const o = (await getOrder(id)) as OrderRow;
  const post = (ref: string, debitAccount: string, creditAccount: string, usdMicros: bigint, amt: bigint) =>
    postLedger(getDb(), {
      ref: `${ref}:${id}`,
      orderId: id,
      debitAccount,
      creditAccount,
      usdMicros,
      assetAmt: amt,
      asset: o.payWith,
    });
  let from: OrderStatus = o.status;
  for (const to of path) {
    if (to === 'landed') {
      const base = { orderId: id, txHash: hash32(`dep-${id}`), block: 10n };
      const fee = o.total - o.amountIn;
      await insertClaims(
        getDb(),
        [
          { ...base, kind: 'deposit', logIndex: 1, amount: o.amountIn },
          ...(fee > 0n ? [{ ...base, kind: 'fee' as const, logIndex: 2, amount: fee }] : []),
        ],
        { chainId: 4663, asset: o.payWith, source: 'logs' },
      );
      await post('deposit', 'relay_in_flight', 'buyer', o.totalMicros - o.kestrelFeeMicros, o.amountIn);
      if (fee > 0n) await post('fee', 'fee_safe', 'buyer', o.kestrelFeeMicros, fee);
    }
    if (to === 'bridged')
      await post(
        'bridge',
        'provider_invoice',
        'relay_in_flight',
        o.totalMicros - o.kestrelFeeMicros,
        o.amountIn,
      );
    await transition(id, from, to, { actor: 'worker', ...(to === 'review' ? { reason } : {}) });
    from = to;
  }
  return (await getOrder(id)) as OrderRow;
}

async function issuedCard(): Promise<string> {
  const o = await createCheckout(req);
  await walk(o.orderId, ['landed', 'bridged', 'paid']);
  await mockControl.markPaid(o.invoiceId);
  expect(await advanceOrder(o.orderId)).toBe('issued');
  return o.orderId;
}

/** A top-up the Provider was paid for and had not credited after the wait: in review. */
async function topupInReview() {
  const cardOrder = await issuedCard();
  const leg = await createCardTopup({ parentOrderId: cardOrder, buyer: BUYER });
  await walk(leg.orderId, ['landed', 'bridged']);
  await mockControl.payTopup(leg.invoiceId);
  now = () => Date.now() + (orderSettings.stuckSec + 60) * 1000;
  expect(await advanceOrder(leg.orderId)).toBe('review');
  expect((await getOrder(leg.orderId))?.reviewReason).toBe('topup_not_credited');
  now = () => Date.now();
  return { cardOrder, leg };
}

describe('a top-up in review: the owner exit "Provider delivered"', () => {
  test('credited: back to paid, the worker closes it and its card order, no second issue or payment', async () => {
    const { cardOrder, leg } = await topupInReview();
    await mockControl.creditTopup(leg.invoiceId);
    let issued = 0;
    provider = {
      ...twoStepMockProvider,
      issue: async (...a) => {
        issued++;
        return twoStepMockProvider.issue(...a);
      },
    };
    const r = await markDelivered(leg.orderId, { reason: 'the Provider credited it late' });
    expect(r.order.status).toBe('paid');
    expect(await advanceOrder(leg.orderId)).toBe('fulfilled');
    expect(await status(cardOrder)).toBe('fulfilled');
    expect(issued).toBe(0);
    expect(await getDb().select().from(cards).where(eq(cards.orderId, leg.orderId))).toHaveLength(0);
    // the card takes another top-up again
    const next = await createCardTopup({ parentOrderId: cardOrder, buyer: BUYER, amountMicros: 20_000_000n });
    expect(next.orderId).not.toBe(leg.orderId);
    const bad = (await runReconcile({ alert: false })).mismatches.filter(
      (m) => m.orderId === cardOrder || m.orderId === leg.orderId,
    );
    expect(bad).toEqual([]);
  });
  test('paid but not credited: refused with the real state, nothing changes', async () => {
    const { leg } = await topupInReview();
    await expect(markDelivered(leg.orderId, { reason: 'x' })).rejects.toThrow('paid, not credited');
    expect(await status(leg.orderId)).toBe('review');
    // and the record step refuses by itself, whoever calls it
    await expect(
      recordOwnerDelivered(leg.orderId, {
        to: 'paid',
        reason: 'x',
        invoiceState: 'paid',
        providerCardId: null,
        cardStatus: null,
        last4: null,
      }),
    ).rejects.toThrow('credited');
    expect(await status(leg.orderId)).toBe('review');
  });
  test('a card id is refused on a top-up payment', async () => {
    const { leg } = await topupInReview();
    await mockControl.creditTopup(leg.invoiceId);
    await expect(markDelivered(leg.orderId, { reason: 'x', providerCardId: 'card_1' })).rejects.toThrow(
      'no card of its own',
    );
    expect(await status(leg.orderId)).toBe('review');
  });
  test('refund evidence reads the top-up invoice: a paid one is never refunded, a failed one can be', async () => {
    const { leg } = await topupInReview();
    const row = (await getOrder(leg.orderId)) as OrderRow;
    const paid = await refundEvidence(leg.orderId);
    expect(paid.invoiceState).toBe('paid');
    expect(() => provenRefund(row, paid)).toThrow('invoice is paid');
    await mockControl.failTopup(leg.invoiceId);
    const failed = await refundEvidence(leg.orderId);
    expect(failed.invoiceState).toBe('failed');
    expect(provenRefund(row, failed).max).toBe(row.totalMicros);
  });
});

describe('a top-up in review: the worker looks again by itself', () => {
  test('credited late: fulfilled with its card order, once', async () => {
    const { cardOrder, leg } = await topupInReview();
    expect(await advanceOrder(leg.orderId)).toBe('review');
    await mockControl.creditTopup(leg.invoiceId);
    expect(await advanceOrder(leg.orderId)).toBe('fulfilled');
    expect(await status(cardOrder)).toBe('fulfilled');
    expect(await advanceOrder(leg.orderId)).toBe('fulfilled');
    const moves = (await auditOf(leg.orderId)).filter((a) => a.fromStatus === 'review');
    expect(moves.map((m) => [m.actor, m.toStatus])).toEqual([['worker', 'paid']]);
  });
  test('the five-minute job finds it', async () => {
    const { leg } = await topupInReview();
    await mockControl.creditTopup(leg.invoiceId);
    const { runSettlementJob } = await import('../settlement/jobs');
    await runSettlementJob({ name: 'settlement-relay-refunds' });
    expect(await status(leg.orderId)).toBe('fulfilled');
  });
  test('an owner action at the same moment wins or loses whole: one move out of review', async () => {
    const { cardOrder, leg } = await topupInReview();
    await mockControl.creditTopup(leg.invoiceId);
    await Promise.allSettled([markDelivered(leg.orderId, { reason: 'late' }), advanceOrder(leg.orderId)]);
    expect(await advanceOrder(leg.orderId)).toBe('fulfilled');
    expect(await status(cardOrder)).toBe('fulfilled');
    expect((await auditOf(leg.orderId)).filter((a) => a.fromStatus === 'review')).toHaveLength(1);
  });
  test('any other review reason, and any card order, is left to the owner', async () => {
    const cardOrder = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: cardOrder, buyer: BUYER });
    await walk(leg.orderId, ['landed', 'review'], 'relay_stuck');
    await mockControl.payTopup(leg.invoiceId);
    await mockControl.creditTopup(leg.invoiceId);
    expect(await advanceOrder(leg.orderId)).toBe('review');
    expect(() => assertTransition('review', 'paid', 'worker')).toThrow('owner only');
    expect(() => assertTransition('review', 'fulfilled', 'worker', { topupCredited: true })).toThrow(
      'owner only',
    );
  });
});

describe('a two-step card order in review', () => {
  async function cardInReview() {
    const o = await createCheckout(req);
    await walk(o.orderId, ['landed', 'bridged', 'paid', 'review'], 'provider_issue_failed');
    await mockControl.markPaid(o.invoiceId);
    const { cardId } = await twoStepMockProvider.issue(o.invoiceId, o.orderId);
    await mockControl.deliver(cardId, '1234');
    return { id: o.orderId, cardId };
  }
  test('card shown delivered: issued (nothing is loaded yet), and its first top-up still completes it', async () => {
    const { id, cardId } = await cardInReview();
    const r = await markDelivered(id, { reason: 'issued late', providerCardId: cardId });
    expect(r.order.status).toBe('issued');
    expect(r.order.issuedAt).not.toBeNull();
    const [card] = await getDb().select().from(cards).where(eq(cards.orderId, id));
    expect(card).toMatchObject({ providerCardId: cardId, status: 'delivered', last4: '1234' });
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    expect(leg.amountMicros).toBe(FACE.toString());
    await walk(leg.orderId, ['landed', 'bridged']);
    await mockControl.payTopup(leg.invoiceId);
    await mockControl.creditTopup(leg.invoiceId);
    expect(await advanceOrder(leg.orderId)).toBe('fulfilled');
    expect(await status(id)).toBe('fulfilled');
  });
  test('the record step never closes it as fulfilled, and a one-payment card never goes to issued', async () => {
    const { id, cardId } = await cardInReview();
    const d = {
      reason: 'x',
      invoiceState: 'paid',
      providerCardId: cardId,
      cardStatus: 'delivered',
      last4: null,
    };
    await expect(recordOwnerDelivered(id, { ...d, to: 'fulfilled' })).rejects.toThrow('top-up');
    provider = mockProvider;
    const one = await createCheckout(req);
    await walk(one.orderId, ['landed', 'bridged', 'paid', 'review'], 'provider_issue_failed');
    await expect(recordOwnerDelivered(one.orderId, { ...d, to: 'issued' })).rejects.toThrow('one payment');
    expect(await status(id)).toBe('review');
    expect(await status(one.orderId)).toBe('review');
  });
  test('review leads to issued for the owner only', () => {
    expect([...TRANSITIONS.review].sort()).toEqual(['fulfilled', 'issued', 'landed', 'paid', 'refunded']);
    expect(() => assertTransition('review', 'issued', 'owner')).not.toThrow();
    for (const a of ['worker', 'api', 'provider'] as const)
      expect(() => assertTransition('review', 'issued', a, { topupCredited: true })).toThrow('owner only');
  });
});

describe('a Provider state that stays unreadable', () => {
  const down = async (): Promise<never> => {
    throw new ProviderError('unknown', 'unavailable');
  };
  const later = () => {
    now = () => Date.now() + (orderSettings.stuckSec + 60) * 1000;
  };
  test('card invoice: waits, then review with a critical alert', async () => {
    const o = await createCheckout(req);
    await walk(o.orderId, ['landed', 'bridged']);
    provider = { ...twoStepMockProvider, invoiceState: down };
    expect(await advanceOrder(o.orderId)).toBe('bridged');
    later();
    expect(await advanceOrder(o.orderId)).toBe('review');
    expect((await getOrder(o.orderId))?.reviewReason).toBe('invoice_unreadable_after_bridge');
    expect(alerts).toContainEqual({ key: `order-review:${o.orderId}`, level: 'critical' });
  });
  for (const [name, broken] of [
    ['top-up invoice', { topupState: down }],
    ['a Provider with no top-up read', { topupState: undefined }],
  ] as const)
    test(`${name}: waits, then review with a critical alert`, async () => {
      const id = await issuedCard();
      const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
      await walk(leg.orderId, ['landed', 'bridged']);
      provider = { ...twoStepMockProvider, ...broken };
      expect(await advanceOrder(leg.orderId)).toBe('bridged');
      later();
      expect(await advanceOrder(leg.orderId)).toBe('review');
      expect((await getOrder(leg.orderId))?.reviewReason).toBe('invoice_unreadable_after_bridge');
      expect(alerts).toContainEqual({ key: `order-review:${leg.orderId}`, level: 'critical' });
    });
});

/** Turns a built order into an ETH one (the pay unit and the amounts; the calls are not read here). */
const WEI_IN = 20_000_000_000_000_000n;
const WEI_FEE = 250_000_000_000_000n;
const asEth = (id: string) =>
  getDb()
    .update(orders)
    .set({ payWith: 'ETH', amountIn: WEI_IN, total: WEI_IN + WEI_FEE, ethUsdPrice8: 300_000_000_000n })
    .where(eq(orders.id, id));

describe('an ETH order Relay refunded: the owner exit', () => {
  // read through the namespace: on a tree without the exit these tests fail, the others still run
  const settle = (id: string, o: { reason: string; amountWei?: bigint }) =>
    (
      relayRefund as unknown as {
        settleEthRelayRefund: (
          id: string,
          o: { reason: string; amountWei?: bigint },
        ) => Promise<{ status: string | null; reason: string | null; amountWei?: bigint }>;
      }
    ).settleEthRelayRefund(id, o);

  async function ethRefunded(
    o: { value?: bigint; from?: Hex; to?: Hex; input?: Hex; block?: bigint; reverted?: boolean } = {},
  ) {
    const c = await createCheckout(req);
    await getDb().update(orders).set({ kestrelFeeMicros: 750_000n }).where(eq(orders.id, c.orderId));
    await asEth(c.orderId);
    await walk(c.orderId, ['landed', 'review'], 'relay_refund');
    const tx = hash32(`relay-refund-${c.orderId}`);
    txs.set(tx, {
      from: o.from ?? SOLVER,
      to: o.to ?? BUYER,
      value: o.value ?? WEI_IN,
      input: o.input ?? '0x',
      chainId: 4663,
    });
    mined.set(tx, { status: o.reverted ? 'reverted' : 'success', blockNumber: o.block ?? 20n });
    relayState = 'refund';
    const detail = {
      status: 'refund',
      inTxHashes: [hash32(`dep-${c.orderId}`)] as string[],
      txHashes: [tx] as string[],
      originChainId: 4663,
      refundFailReason: null as string | null,
    };
    relayRefund.relayRefundDeps.status = async () => detail;
    relayRefund.relayRefundDeps.solvers = async () => [SOLVER];
    return { id: c.orderId, tx, detail };
  }

  test('proven on chain: refunded once, with the refund row and a ledger that balances', async () => {
    const { id, tx } = await ethRefunded();
    // the owner's own USDG refund stays refused: Relay already paid the buyer back
    const row = (await getOrder(id)) as OrderRow;
    expect(() => provenRefund(row, { ...REFUNDABLE, relayState: 'refund' })).toThrow('do not refund again');
    expect(await settle(id, { reason: 'Relay refunded' })).toMatchObject({
      status: 'refunded',
      reason: null,
    });
    const [r] = await getDb().select().from(refunds).where(eq(refunds.orderId, id));
    expect(r).toMatchObject({ asset: 'ETH', amount: WEI_IN, source: 'relay', txHash: tx, toAddress: BUYER });
    const post = await getDb()
      .select()
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.orderId, id), eq(ledgerEntries.entryRef, `relay-refund:${id}`)));
    expect(post).toHaveLength(2);
    expect(post.every((p) => p.asset === 'ETH' && p.assetAmt === WEI_IN)).toBe(true);
    const move = (await auditOf(id)).find((a) => a.toStatus === 'refunded');
    expect(move?.actor).toBe('owner');
    expect((await runReconcile({ alert: false })).mismatches.filter((m) => m.orderId === id)).toEqual([]);
    expect((await settle(id, { reason: 'again' })).reason).toBe('not_matchable_status');
    expect(await getDb().select().from(refunds)).toHaveLength(1);
  });
  test('the worker still never matches it alone', async () => {
    const { id } = await ethRefunded();
    expect((await relayRefund.settleRelayRefund(id)).reason).toBe('eth_not_matched');
    expect(await advanceOrder(id)).toBe('review');
  });
  test('less than the deposit (Relay kept its gas): only with the exact amount named, and never far below', async () => {
    const short = WEI_IN - 1_000_000_000_000n;
    const a = await ethRefunded({ value: short });
    expect(await settle(a.id, { reason: 'x' })).toMatchObject({
      reason: 'no_exact_transfer',
      amountWei: short,
    });
    expect((await settle(a.id, { reason: 'x', amountWei: short + 1n })).reason).toBe('no_exact_transfer');
    expect(await status(a.id)).toBe('review');
    expect((await settle(a.id, { reason: 'x', amountWei: short })).status).toBe('refunded');
    const [r] = await getDb().select().from(refunds).where(eq(refunds.orderId, a.id));
    expect(r?.amount).toBe(short);
    const low = (WEI_IN * 98n) / 100n;
    const b = await ethRefunded({ value: low });
    expect((await settle(b.id, { reason: 'x', amountWei: low })).reason).toBe('no_exact_transfer');
    expect(await status(b.id)).toBe('review');
  });
  for (const [name, o, why] of [
    ['sent by an address that is not Relay', { from: OTHER }, 'no_exact_transfer'],
    ['sent to someone else', { to: OTHER }, 'no_exact_transfer'],
    ['more than the deposit', { value: WEI_IN + 1n }, 'no_exact_transfer'],
    ['reverted', { reverted: true }, 'no_exact_transfer'],
    ['mined before the deposit', { block: 10n }, 'no_exact_transfer'],
  ] as const)
    test(`a refund ${name}: refused`, async () => {
      const { id } = await ethRefunded(o);
      const r = await settle(id, { reason: 'x', ...('value' in o ? { amountWei: o.value } : {}) });
      expect(r.reason).toBe(why);
      expect(await status(id)).toBe('review');
      expect(await getDb().select().from(refunds)).toHaveLength(0);
    });
  test('not a Relay refund, not linked to our deposit, or unreadable: refused', async () => {
    const { id, detail } = await ethRefunded();
    detail.inTxHashes = [hash32('someone else')];
    expect((await settle(id, { reason: 'x' })).reason).toBe('deposit_not_linked');
    detail.inTxHashes = [hash32(`dep-${id}`)];
    detail.status = 'success';
    expect((await settle(id, { reason: 'x' })).reason).toBe('not_refund');
    detail.status = 'refund';
    detail.refundFailReason = 'NOPE';
    expect((await settle(id, { reason: 'x' })).reason).toBe('refund_failed');
    await expect(settle(id, { reason: ' ' })).rejects.toThrow('reason');
    expect(await status(id)).toBe('review');
  });
  test('one refund transaction closes one order', async () => {
    const a = await ethRefunded();
    expect((await settle(a.id, { reason: 'x' })).status).toBe('refunded');
    const b = await ethRefunded();
    b.detail.txHashes = [a.tx];
    expect((await settle(b.id, { reason: 'x' })).reason).toBe('not_recorded');
    expect(await status(b.id)).toBe('review');
    expect(await getDb().select().from(refunds)).toHaveLength(1);
  });
});
const REFUNDABLE = { depositTx: '0x1', feeTx: '0x1', invoiceState: 'open', refunded: false };

describe('fee credit of a refunded ETH top-up', () => {
  async function credit(r: {
    asset: 'USDG' | 'ETH';
    amount: bigint;
  }): Promise<{ credit: bigint; fee: bigint }> {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    await asEth(leg.orderId);
    await getDb().update(orders).set({ status: 'refunded' }).where(eq(orders.id, leg.orderId));
    await getDb()
      .insert(refunds)
      .values({
        orderId: leg.orderId,
        ...r,
        toAddress: BUYER,
        txHash: hash32(`r-${leg.orderId}`),
        source: r.asset === 'ETH' ? 'relay' : 'owner',
        reason: 'x',
      });
    const row = (await getOrder(leg.orderId)) as OrderRow;
    return { credit: await feeCredit((await getOrder(id)) as OrderRow, [row]), fee: row.kestrelFeeMicros };
  }
  const totals = async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    return { total: BigInt(leg.totalMicros), fee: BigInt(leg.kestrelFeeMicros) };
  };
  test('refunded in full in USDG by the owners: the fee went back, so it is no credit', async () => {
    const { total } = await totals();
    expect((await credit({ asset: 'USDG', amount: total })).credit).toBe(0n);
  });
  test('only the deposit back (USDG by the owners, or ETH by Relay): the fee was kept and is credit', async () => {
    const { total, fee } = await totals();
    const usdg = await credit({ asset: 'USDG', amount: total - fee });
    expect(usdg.credit).toBe(usdg.fee);
    const eth = await credit({ asset: 'ETH', amount: WEI_IN });
    expect(eth.credit).toBe(eth.fee);
    expect(eth.fee).toBeGreaterThan(0n);
  });
});

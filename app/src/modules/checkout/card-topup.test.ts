// The second payment of a two-step card (izipay shape, D7): the card payment pays the issue invoice only, the card is
// issued at 0 and waits (`issued`), its payer builds the top-up payment, the worker settles it like any payment and
// then moves the card order to fulfilled; unpaid past the window it ends `unfunded`. Two-step mock Provider, the
// fork run's Relay stand-in, no chain.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import type { Hex } from 'viem';
import { installRelayMock, type RelayMock } from '../../../scripts/fork-run/relay-mock';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { builtOps, cards, type OrderStatus, orders, refunds } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { decodeCheckoutBatch } from '../../shared/decode';
import { advanceOrder, orderDeps, orderSettings } from '../orders/advance';
import { getOrder, transition } from '../orders/repository';
import { assertTransition, IllegalTransition } from '../orders/states';
import { mockControl, mockProvider, twoStepMockProvider, twoStepTopupCharge } from '../provider/mock';
import { runReconcile } from '../settlement/reconcile';
import { createCardTopup, topupFeeDue } from './card-topup';
import { checkoutSettings, createCheckout, getCheckout, kestrelFee } from './service';

const USDG = config.USDG_ADDRESS.toLowerCase();
const DEPOSITORY = config.RELAY_ALLOWED_TARGETS[0] as string;
const FEE_SAFE = '0x3333333333333333333333333333333333333333';
const BUYER = '0x1111111111111111111111111111111111111111' as Hex;
const OTHER = '0x4444444444444444444444444444444444444444' as Hex;
const FACE = 50_000_000n;
const MIN = 60_000;

let relay: RelayMock;
const saved = { checkout: { ...checkoutSettings }, deps: { ...orderDeps } };
let now = () => Date.now();

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE payment_claims, payment_hints, audit_log, refunds, receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
  );
  const redis = getRedis();
  const keys = [
    ...(await redis.keys('checkout:*')),
    ...(await redis.keys('provider:*')),
    ...(await redis.keys('fraud:vel:*')),
    ...(await redis.keys('kestrel:*')),
    ...(await redis.keys('relay:*')),
    ...(await redis.keys('upstream:*')),
  ];
  if (keys.length) await redis.del(...keys);
  relay = installRelayMock(async () => 300_000_000_000n, config.USDG_ADDRESS);
  now = () => Date.now();
  checkoutSettings.feeSafe = () => FEE_SAFE;
  checkoutSettings.provider = () => twoStepMockProvider;
  checkoutSettings.now = () => now();
  orderDeps.provider = () => twoStepMockProvider;
  orderDeps.now = () => now();
  orderDeps.relayStatus = async () => 'success';
  orderDeps.alert = async () => false;
  orderDeps.logs = () => ({ getBlockNumber: async () => 100n, getLogs: async () => [] });
});
afterEach(() => {
  relay.restore();
  Object.assign(checkoutSettings, saved.checkout);
  Object.assign(orderDeps, saved.deps);
});
afterAll(closeRedis);
afterAll(closeDb);

const req = { buyer: BUYER, productId: 'visa-us-virtual', amountMicros: FACE, recipientEmail: 'a@b.co' };

async function force(id: string, path: OrderStatus[]) {
  for (let i = 1; i < path.length; i++)
    await transition(id, path[i - 1] as OrderStatus, path[i] as OrderStatus, { actor: 'worker' });
}

/** A two-step card order taken to `issued` the way the worker does it: paid invoice, one issue call. */
async function issuedCard(): Promise<string> {
  const o = await createCheckout(req);
  await force(o.orderId, ['built', 'landed', 'bridged', 'paid']);
  await mockControl.markPaid(o.invoiceId);
  expect(await advanceOrder(o.orderId)).toBe('issued');
  return o.orderId;
}

const decodes = (o: Awaited<ReturnType<typeof createCheckout>>) =>
  decodeCheckoutBatch(
    o.calls.map((c) => ({ ...c, value: BigInt(c.value) })),
    { buyer: BUYER, usdg: USDG, depositories: [DEPOSITORY], feeSafe: FEE_SAFE, depositId: o.depositId },
    BigInt(o.total),
  );

describe('the card payment of a two-step card', () => {
  test('pays the issue invoice only: approve + deposit, no Kestrel fee, the second payment shown up front', async () => {
    const o = await createCheckout(req);
    expect(o.calls).toHaveLength(2);
    expect(o.kestrelFeeMicros).toBe('0');
    // the issue invoice is 10 USD; Relay adds 0.04
    expect(o.providerFeeMicros).toBe('10000000');
    expect(o.totalMicros).toBe('10040000');
    expect(o.topupRequired).toBe(true);
    expect(o.topupEstimate).toEqual({
      providerMicros: twoStepTopupCharge(FACE).toString(),
      kestrelFeeMicros: kestrelFee(FACE, config.KESTREL_FEE_BPS).toString(),
    });
    expect(decodes(o).totalOut).toBe(10_040_000n);
    const row = await getOrder(o.orderId);
    expect(row?.leg).toBe('card');
    expect(row?.topupRequired).toBe(true);
    const [op] = await getDb().select().from(builtOps).where(eq(builtOps.orderId, o.orderId));
    expect(op?.feeAmount).toBe(0n);
    expect(op?.feeRecipient).toBe(FEE_SAFE);
  });
  test('a one-invoice Provider keeps the three-call payment with the fee', async () => {
    checkoutSettings.provider = () => mockProvider;
    const o = await createCheckout(req);
    expect(o.calls).toHaveLength(3);
    expect(o.topupRequired).toBeUndefined();
    expect((await getOrder(o.orderId))?.topupRequired).toBe(false);
  });
  test('paid: the worker issues the card and the order waits for its top-up (issued, card at 0)', async () => {
    const id = await issuedCard();
    const row = await getOrder(id);
    expect(row?.issuedAt).not.toBeNull();
    const [card] = await getDb().select().from(cards).where(eq(cards.orderId, id));
    expect(card?.providerCardId).toMatch(/^card_/);
    // nothing else happens while the window is open
    expect(await advanceOrder(id)).toBe('issued');
  });
});

describe('building the top-up payment', () => {
  test('refused before the card is issued', async () => {
    const o = await createCheckout(req);
    await expect(createCardTopup({ parentOrderId: o.orderId, buyer: BUYER })).rejects.toThrow(
      'not issued yet',
    );
  });
  test('only the payer: any other wallet sees no order', async () => {
    const id = await issuedCard();
    await expect(createCardTopup({ parentOrderId: id, buyer: OTHER })).rejects.toThrow('Order not found');
  });
  test('the face value on the top-up invoice plus the whole Kestrel fee, bound to the card order', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    const charge = twoStepTopupCharge(FACE);
    const fee = kestrelFee(FACE, config.KESTREL_FEE_BPS);
    expect(leg.calls).toHaveLength(3);
    expect(leg.leg).toBe('topup');
    expect(leg.parentOrderId).toBe(id);
    expect(leg.amountMicros).toBe(FACE.toString());
    expect(leg.providerFeeMicros).toBe((charge - FACE).toString());
    expect(leg.kestrelFeeMicros).toBe(fee.toString());
    expect(leg.totalMicros).toBe((charge + 40_000n + fee).toString());
    expect(decodes(leg).totalOut).toBe(charge + 40_000n + fee);
    // card payment fee (0) + top-up fee = the card's whole fee: what the SDK's fee ceiling allows
    expect(BigInt(leg.kestrelFeeMicros) <= (FACE * BigInt(config.KESTREL_FEE_BPS) + 9_999n) / 10_000n).toBe(
      true,
    );
    const row = await getOrder(leg.orderId);
    expect(row?.leg).toBe('topup');
    expect(row?.parentOrderId).toBe(id);
    expect(row?.providerInvoiceId).toMatch(/^ctopup_/);
    expect((await getOrder(id))?.topupAttempts).toBe(1);
  });
  test('one open top-up per card: the open one is offered again, never a second', async () => {
    const id = await issuedCard();
    const a = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    const b = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    expect(b.orderId).toBe(a.orderId);
    await expect(createCardTopup({ parentOrderId: id, buyer: BUYER, payWith: 'ETH' })).rejects.toThrow(
      'already open',
    );
    expect((await getOrder(id))?.topupAttempts).toBe(1);
    // the database refuses a second open top-up even past the service
    const copy = sql`insert into orders select (jsonb_populate_record(null::orders, to_jsonb(o) || jsonb_build_object(
      'id', 'ord_' || md5('second'), 'relay_request_id', '0x' || md5('r') || md5('s'),
      'provider_invoice_id', 'ctopup_second', 'support_id', null))).* from orders o where o.id = ${a.orderId}`;
    const err = await getDb()
      .execute(copy)
      .then(() => '')
      .catch(
        (e: { cause?: { constraint_name?: string }; message: string }) =>
          e.cause?.constraint_name ?? e.message,
      );
    expect(err).toContain('orders_one_open_topup_leg_uq');
  });
  test('closed past the top-up window and past the attempt cap', async () => {
    const id = await issuedCard();
    now = () => Date.now() + config.TOPUP_LEG_WINDOW_SEC * 1000 + MIN;
    await expect(createCardTopup({ parentOrderId: id, buyer: BUYER })).rejects.toThrow('window');
    now = () => Date.now();
    await getDb()
      .update(orders)
      .set({ topupAttempts: config.TOPUP_LEG_MAX_ATTEMPTS })
      .where(eq(orders.id, id));
    await expect(createCardTopup({ parentOrderId: id, buyer: BUYER })).rejects.toThrow(
      'every top-up attempt',
    );
  });
  test('fee credit: a fee already paid for the card is not charged again (bulk rows pay it with the card)', async () => {
    const id = await issuedCard();
    const fee = kestrelFee(FACE, config.KESTREL_FEE_BPS);
    await getDb().update(orders).set({ kestrelFeeMicros: fee }).where(eq(orders.id, id));
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    expect(leg.kestrelFeeMicros).toBe('0');
    expect(leg.calls).toHaveLength(2);
    expect(topupFeeDue(FACE, fee - 1n)).toBe(1n);
  });
  test('fee credit: a refunded top-up whose refund did not include its fee pays toward the next', async () => {
    const id = await issuedCard();
    const first = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    const firstFee = BigInt(first.kestrelFeeMicros);
    // Relay sent the deposit back (not the fee, which went to the fee Safe)
    await getDb().update(orders).set({ status: 'refunded' }).where(eq(orders.id, first.orderId));
    await getDb()
      .insert(refunds)
      .values({
        orderId: first.orderId,
        asset: 'USDG',
        amount: BigInt(first.amountIn),
        toAddress: BUYER,
        txHash: `0x${'ab'.repeat(32)}`,
        source: 'relay',
        reason: 'relay_refund',
      });
    const second = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    expect(BigInt(second.kestrelFeeMicros)).toBe(kestrelFee(FACE, config.KESTREL_FEE_BPS) - firstFee);
    expect(second.kestrelFeeMicros).toBe('0');
  });
  test('HTTP: POST /v1/checkout/:id/topup builds it; GET shows the top-up due and its deadline', async () => {
    const app = createApp();
    const id = await issuedCard();
    const before = (await (await app.request(`/v1/checkout/${id}`)).json()) as {
      progress: { status: string; topup: { due: boolean; deadline: string; attemptsLeft: number } };
    };
    expect(before.progress.status).toBe('issued');
    expect(before.progress.topup.due).toBe(true);
    expect(new Date(before.progress.topup.deadline).getTime()).toBeGreaterThan(Date.now());
    const r = await app.request(`/v1/checkout/${id}/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9' },
      body: JSON.stringify({ buyer: BUYER }),
    });
    expect(r.status).toBe(201);
    const leg = (await r.json()) as { orderId: string; leg: string; parentOrderId: string; calls: unknown[] };
    expect(leg.leg).toBe('topup');
    expect(leg.parentOrderId).toBe(id);
    expect(leg.calls).toHaveLength(3);
    const after = (await (await app.request(`/v1/checkout/${id}`)).json()) as {
      progress: { topup: { due: boolean; latest: { orderId: string; status: string } } };
    };
    expect(after.progress.topup.due).toBe(false);
    expect(after.progress.topup.latest).toEqual({ orderId: leg.orderId, status: 'built' });
    const other = await app.request(`/v1/checkout/${id}/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9' },
      body: JSON.stringify({ buyer: OTHER }),
    });
    expect(other.status).toBe(404);
  });
});

describe('the worker on the top-up payment', () => {
  test('waits for the Provider to credit the card, then fulfils the payment and the card order', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    await force(leg.orderId, ['built', 'landed']);
    // a top-up landing is the same card: no second card counted, straight to the route
    expect(await advanceOrder(leg.orderId)).toBe('bridged');
    expect(await advanceOrder(leg.orderId)).toBe('bridged');
    await mockControl.payTopup(leg.invoiceId);
    // paid at the Provider is not on the card yet
    expect(await advanceOrder(leg.orderId)).toBe('bridged');
    await mockControl.creditTopup(leg.invoiceId);
    expect(await advanceOrder(leg.orderId)).toBe('fulfilled');
    expect((await getOrder(id))?.status).toBe('fulfilled');
    // no card of its own
    expect(await getDb().select().from(cards).where(eq(cards.orderId, leg.orderId))).toHaveLength(0);
    // the card order's built op closes with it
    const [op] = await getDb().select().from(builtOps).where(eq(builtOps.orderId, id));
    expect(op?.open).toBe(false);
  });
  test('credited but stuck at paid past the stuck time: review, never a second payment', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    await force(leg.orderId, ['built', 'landed', 'bridged']);
    await mockControl.payTopup(leg.invoiceId);
    now = () => Date.now() + (orderSettings.stuckSec + 60) * 1000;
    expect(await advanceOrder(leg.orderId)).toBe('review');
    expect((await getOrder(leg.orderId))?.reviewReason).toBe('topup_not_credited');
    // the card order waits while its top-up is in review, even past the window
    now = () => Date.now() + config.TOPUP_LEG_WINDOW_SEC * 1000 + MIN;
    expect(await advanceOrder(id)).toBe('issued');
  });
  test('an unpaid top-up expires on its own invoice; the card waits for another until the window ends', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    now = () => leg.invoiceExpiresAt + MIN;
    expect(await advanceOrder(leg.orderId)).toBe('expired');
    expect(await advanceOrder(id)).toBe('issued');
    // a new one can be built while the window is open
    now = () => Date.now();
    const again = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    expect(again.orderId).not.toBe(leg.orderId);
  });
  test('an unpaid top-up whose invoice the Provider says is paid goes to review, not expired', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    await mockControl.payTopup(leg.invoiceId);
    now = () => leg.invoiceExpiresAt + MIN;
    expect(await advanceOrder(leg.orderId)).toBe('built');
    now = () => leg.invoiceExpiresAt + (orderSettings.stuckSec + 60) * 1000;
    expect(await advanceOrder(leg.orderId)).toBe('review');
  });
  test('no top-up paid by the end of the window: unfunded (the card stays issued at 0)', async () => {
    const id = await issuedCard();
    now = () => Date.now() + config.TOPUP_LEG_WINDOW_SEC * 1000 + MIN;
    expect(await advanceOrder(id)).toBe('unfunded');
    const res = (await (await createApp().request(`/v1/checkout/${id}`)).json()) as {
      progress: { status: string; topup: { due: boolean } };
    };
    expect(res.progress.status).toBe('unfunded');
    expect(res.progress.topup.due).toBe(false);
    await expect(createCardTopup({ parentOrderId: id, buyer: BUYER })).rejects.toThrow('closed');
  });
  test('every attempt used and none open: unfunded before the window ends', async () => {
    const id = await issuedCard();
    await getDb()
      .update(orders)
      .set({ topupAttempts: config.TOPUP_LEG_MAX_ATTEMPTS })
      .where(eq(orders.id, id));
    expect(await advanceOrder(id)).toBe('unfunded');
  });
  test('issued -> fulfilled needs a credited top-up; unfunded is final', () => {
    expect(() => assertTransition('issued', 'fulfilled', 'worker')).toThrow(IllegalTransition);
    expect(() => assertTransition('issued', 'fulfilled', 'owner')).toThrow('credited top-up');
    expect(() => assertTransition('issued', 'fulfilled', 'worker', { topupCredited: true })).not.toThrow();
    expect(() => assertTransition('unfunded', 'fulfilled', 'owner')).toThrow(IllegalTransition);
  });
  test('reconcile: an issued card order and its fulfilled top-up are consistent', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    await force(leg.orderId, ['built', 'landed', 'bridged']);
    await mockControl.payTopup(leg.invoiceId);
    await mockControl.creditTopup(leg.invoiceId);
    expect(await advanceOrder(leg.orderId)).toBe('fulfilled');
    const report = await runReconcile({ alert: false });
    const kinds = report.mismatches
      .filter((m) => m.orderId === id || m.orderId === leg.orderId)
      .map((m) => m.kind)
      .filter((k) => !k.startsWith('ledger_') && k !== 'claim_without_posting');
    expect(kinds).toEqual([]);
  });
});

test('the stored quote copy is unchanged by the worker; GET adds the live progress', async () => {
  const id = await issuedCard();
  expect((await getCheckout(id))?.status).toBe('built');
});

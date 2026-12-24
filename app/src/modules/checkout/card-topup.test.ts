// Top-ups of a two-step card (izipay shape, D7): the card payment pays the issue invoice only, the card is issued at 0
// and waits (`issued`, no deadline), its payer builds the first top-up (the face value), the worker settles it like any
// payment and then moves the card order to fulfilled; after that the payer may top the card up again, any number of
// times, within the daily caps. Nothing ever reaches `unfunded`. Two-step mock Provider, the fork run's Relay stand-in,
// no chain.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import type { Hex } from 'viem';
import { installRelayMock, type RelayMock } from '../../../scripts/fork-run/relay-mock';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { builtOps, cards, ORDER_STATUSES, type OrderStatus, orders, refunds } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { windDownSettings } from '../../lib/windDown';
import { decodeCheckoutBatch } from '../../shared/decode';
import { advanceOrder, orderDeps, orderSettings } from '../orders/advance';
import { getOrder, insertBatchOrder, transition } from '../orders/repository';
import { assertTransition, IllegalTransition, TRANSITIONS } from '../orders/states';
import { moneyDeps } from '../orders/worker';
import { httpSettings } from '../provider/http';
import { izipayProvider } from '../provider/izipay';
import { mockControl, mockProvider, twoStepMockProvider, twoStepTopupCharge } from '../provider/mock';
import { ProviderError } from '../provider/types';
import { runReconcile } from '../settlement/reconcile';
import { cardTopupCaps, createCardTopup, topupFeeDue, topupsToday } from './card-topup';
import { TOPUP_NOTE, view } from './routes';
import { checkoutSettings, createCheckout, getCheckout, kestrelFee } from './service';

const USDG = config.USDG_ADDRESS.toLowerCase();
const DEPOSITORY = config.RELAY_ALLOWED_TARGETS[0] as string;
const FEE_SAFE = '0x3333333333333333333333333333333333333333';
const BUYER = '0x1111111111111111111111111111111111111111' as Hex;
const OTHER = '0x4444444444444444444444444444444444444444' as Hex;
const FACE = 50_000_000n;
const MIN = 60_000;

let relay: RelayMock;
const saved = {
  checkout: { ...checkoutSettings },
  deps: { ...orderDeps },
  caps: { ...cardTopupCaps },
  wind: { ...windDownSettings },
};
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
    ...(await redis.keys('rl:*')),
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
  Object.assign(cardTopupCaps, saved.caps);
  Object.assign(windDownSettings, saved.wind);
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

/** Takes a built top-up payment through to fulfilled the way the worker does (landed, bridged, credited). */
async function settle(leg: Awaited<ReturnType<typeof createCardTopup>>): Promise<void> {
  await force(leg.orderId, ['built', 'landed', 'bridged']);
  await mockControl.payTopup(leg.invoiceId);
  await mockControl.creditTopup(leg.invoiceId);
  expect(await advanceOrder(leg.orderId)).toBe('fulfilled');
}

/** An issued card whose first top-up (the face value) is credited: the card order is fulfilled. */
async function loadedCard(): Promise<string> {
  const id = await issuedCard();
  await settle(await createCardTopup({ parentOrderId: id, buyer: BUYER }));
  expect((await getOrder(id))?.status).toBe('fulfilled');
  return id;
}

const decodes = (o: Awaited<ReturnType<typeof createCheckout>>) =>
  decodeCheckoutBatch(
    o.calls.map((c) => ({ ...c, value: BigInt(c.value) })),
    { buyer: BUYER, usdg: USDG, depositories: [DEPOSITORY], feeSafe: FEE_SAFE, depositId: o.depositId },
    BigInt(o.total),
  );

describe('a load that izipay credited and calls funded from the balance', () => {
  const http = { ...httpSettings };
  afterEach(() => {
    Object.assign(httpSettings, http);
  });
  const izipayReads = () => {
    Object.assign(httpSettings, {
      baseUrl: () => 'https://izipay.me/api/v1',
      apiKey: () => 'izpk_live_not_a_real_key',
      apiSecret: () => 'izps_not_a_real_secret',
      fetch: async (url: string) => {
        const data = {
          topup_id: new URL(url).pathname.split('/').at(-1),
          status: 'credited',
          funded_from: 'balance',
          pay_currency: 'balance',
        };
        return new Response(JSON.stringify({ success: true, data }));
      },
    });
    orderDeps.provider = () => ({ ...twoStepMockProvider, topupState: izipayProvider.topupState });
  };
  test('the buyer paid: the load and its card order are fulfilled', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    await force(leg.orderId, ['built', 'landed', 'bridged']);
    izipayReads();
    expect(await advanceOrder(leg.orderId)).toBe('fulfilled');
    expect((await getOrder(id))?.status).toBe('fulfilled');
  });
  test('nobody paid: it is never fulfilled, a person looks', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    izipayReads();
    now = () => Date.now() + 3 * 86_400_000;
    for (let i = 0; i < 3; i++) await advanceOrder(leg.orderId);
    const row = await getOrder(leg.orderId);
    expect(row?.status).toBe('review');
    expect(row?.reviewReason).toBe('paid_without_landed_payment');
    expect((await getOrder(id))?.status).toBe('issued');
  });
});

describe('the card payment of a two-step card', () => {
  test('pays the issue invoice only: approve + deposit, no Kestrel fee, the second payment shown up front', async () => {
    const o = await createCheckout(req);
    expect(o.calls).toHaveLength(2);
    expect(o.kestrelFeeMicros).toBe('0');
    // the issue invoice is 10 USD; Relay adds 0.04
    expect(o.providerFeeMicros).toBe('10000000');
    expect(o.totalMicros).toBe('10040000');
    expect(o.topupRequired).toBe(true);
    // the quote says plainly that the card is loaded by a second payment (no cut-off, nothing about refunds)
    const shown = view(o) as { topupNote?: string };
    expect(shown.topupNote).toBe(TOPUP_NOTE);
    expect(shown.topupNote).not.toMatch(/refund|unfunded|deadline|window/i);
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
  test('paid but still being issued by the Provider: try again shortly, never "refused"', async () => {
    const id = await issuedCard();
    checkoutSettings.provider = () => ({
      ...twoStepMockProvider,
      topupInvoice: async () => {
        throw new ProviderError('rejected', 'unavailable', 'CARD_NOT_READY');
      },
    });
    await expect(createCardTopup({ parentOrderId: id, buyer: BUYER })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'The card is still being issued. Try again in a minute. Nothing was charged.',
    });
    // nothing is left open: the same press works once the card is there
    checkoutSettings.provider = () => twoStepMockProvider;
    expect((await createCardTopup({ parentOrderId: id, buyer: BUYER })).parentOrderId).toBe(id);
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
  test('no deadline and no attempt cap: a year after issue, after many expired attempts, a top-up still builds', async () => {
    const id = await issuedCard();
    // issued a year ago, 50 top-ups built since (none paid): still open
    await getDb()
      .update(orders)
      .set({ topupAttempts: 50, issuedAt: new Date(Date.now() - 365 * 86_400_000) })
      .where(eq(orders.id, id));
    expect(await advanceOrder(id)).toBe('issued');
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    expect(leg.amountMicros).toBe(FACE.toString());
    expect((await getOrder(id))?.topupAttempts).toBe(51);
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
  test('HTTP: POST /v1/checkout/:id/topup builds it; GET shows the top-up due (no deadline)', async () => {
    const app = createApp();
    const id = await issuedCard();
    const before = (await (await app.request(`/v1/checkout/${id}`)).json()) as {
      progress: { status: string; topup: Record<string, unknown> };
    };
    expect(before.progress.status).toBe('issued');
    expect(before.progress.topup).toEqual({ due: true, available: true, credited: 0, latest: null });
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
      progress: { topup: { due: boolean; available: boolean; latest: { orderId: string; status: string } } };
    };
    expect(after.progress.topup.due).toBe(false);
    expect(after.progress.topup.available).toBe(false);
    expect(after.progress.topup.latest).toEqual({ orderId: leg.orderId, status: 'built' });
    const other = await app.request(`/v1/checkout/${id}/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9' },
      body: JSON.stringify({ buyer: OTHER }),
    });
    expect(other.status).toBe(404);
  });
});

describe('GET /v1/checkout/:id without a quote copy', () => {
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely in tests
  type Body = Record<string, any>;
  const read = async (id: string) => {
    const r = await createApp().request(`/v1/checkout/${id}`);
    const text = await r.text();
    return { status: r.status, text, body: JSON.parse(text) as Body };
  };
  const topup = (id: string, buyer: string) =>
    createApp().request(`/v1/checkout/${id}/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9' },
      body: JSON.stringify({ buyer }),
    });
  /** The quote copy of an order is dropped after 3 days. */
  const drop = async (id: string) => expect(await getRedis().del(`checkout:order:${id}`)).toBe(1);

  test('a card order: the same facts as the quote, and nothing to pay with', async () => {
    const id = await issuedCard();
    const live = await read(id);
    await drop(id);
    const kept = await read(id);
    expect(kept.status).toBe(200);
    const { calls, contract, depositId, batchHash, topupEstimate, status, ...same } = live.body;
    expect(calls).toHaveLength(2);
    expect(kept.body).toEqual({
      ...same,
      // the price lock of this quote still runs: it is over as far as this answer goes
      lockedUntil: expect.any(String),
      status: 'issued',
      quoteExpired: true,
      calls: [],
    });
    expect(same.productId).toBe('visa-us-virtual');
    expect(Date.parse(live.body.lockedUntil)).toBeGreaterThan(Date.now());
    expect(Date.parse(kept.body.lockedUntil)).toBeLessThanOrEqual(Date.now());
    expect(kept.text).not.toContain(depositId);
    // the payer loads the card from here; nobody else
    expect((await topup(id, OTHER)).status).toBe(404);
    expect((await topup(id, BUYER)).status).toBe(201);
  });

  test('a card of a bulk batch: readable, loadable by its payer only, and nothing of its organization', async () => {
    const orderId = `ord_${'b1'.repeat(16)}`;
    const batchId = `bat_${'b2'.repeat(16)}`;
    const emailHash = `0x${'e3'.repeat(32)}`;
    const invoice = await twoStepMockProvider.createInvoice({ ...req, idemKey: orderId });
    const fee = kestrelFee(FACE, config.KESTREL_FEE_BPS);
    const deposit = { to: DEPOSITORY as Hex, data: '0xfeed' as Hex, value: '0' };
    await insertBatchOrder(getDb(), {
      orderId,
      batchId,
      payer: BUYER,
      productId: req.productId,
      amountMicros: FACE,
      providerFeeMicros: 10_000_000n,
      relayFeeMicros: 40_000n,
      kestrelFeeMicros: fee,
      amountIn: 10_040_000n,
      maxTotalMicros: 12_000_000n,
      relayRequestId: `0x${'d4'.repeat(32)}`,
      invoiceId: invoice.invoiceId,
      invoiceExpiresAt: invoice.expiresAt,
      lockedUntil: new Date(Date.now() + 10 * MIN),
      recipientEmailHash: emailHash,
      batchHash: `0x${'f5'.repeat(32)}`,
      deposit,
      feeSafe: FEE_SAFE,
      topupRequired: true,
      createdAt: new Date(),
    });
    const orgId = `org_${'c6'.repeat(16)}`;
    await getDb().update(orders).set({ orgId }).where(eq(orders.id, orderId));
    const built = await read(orderId);
    expect(built.body).toMatchObject({ status: 'built', quoteExpired: true, calls: [] });
    expect(Date.parse(built.body.lockedUntil)).toBeLessThanOrEqual(Date.now());
    expect((await topup(orderId, BUYER)).status).toBe(409);

    await force(orderId, ['built', 'landed', 'bridged', 'paid']);
    await mockControl.markPaid(invoice.invoiceId);
    expect(await advanceOrder(orderId)).toBe('issued');
    const issued = await read(orderId);
    expect(issued.body.progress).toEqual({
      status: 'issued',
      leg: 'card',
      supportId: null,
      topup: { due: true, available: true, credited: 0, latest: null },
    });
    expect(issued.body.topupRequired).toBe(true);
    // exactly these fields: no payer, email, organization, batch, invoice or built call among them
    expect(Object.keys(issued.body).sort()).toEqual(
      'calls fees leg lockedUntil orderId pay productId progress quoteExpired relayRequestId status topupNote topupRequired'.split(
        ' ',
      ),
    );
    for (const secret of [batchId, orgId, emailHash, invoice.invoiceId, deposit.data, 'f5f5f5', BUYER])
      expect(issued.text).not.toContain(secret);

    expect((await topup(orderId, OTHER)).status).toBe(404);
    const paid = await topup(orderId, BUYER);
    expect(paid.status).toBe(201);
    // its Kestrel fee was paid with the batch
    expect(((await paid.json()) as Body).fees.kestrelFeeMicros).toBe('0');
  });

  test('a load payment, open and then done', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    await drop(id);
    await drop(leg.orderId);
    expect((await read(id)).body.progress.topup).toEqual({
      due: false,
      available: false,
      credited: 0,
      latest: { orderId: leg.orderId, status: 'built' },
    });
    const open = await read(leg.orderId);
    expect(open.body).toMatchObject({ leg: 'topup', parentOrderId: id, status: 'built', calls: [] });
    await settle(leg);
    expect((await read(id)).body.progress).toMatchObject({
      status: 'fulfilled',
      topup: { due: false, available: true, credited: 1 },
    });
  });

  test('review, refunded and expired orders say so and offer no load', async () => {
    const id = await issuedCard();
    await drop(id);
    for (const status of ['review', 'refunded', 'expired'] as const) {
      await getDb().update(orders).set({ status, supportId: 'KST-1' }).where(eq(orders.id, id));
      const { body } = await read(id);
      expect(body).toMatchObject({ status, quoteExpired: true, calls: [] });
      expect(body.progress).toMatchObject({ status, supportId: 'KST-1' });
      expect(body.progress.topup).toMatchObject({ due: false, available: false });
    }
  });

  test('an unknown id and a malformed one get the same 404', async () => {
    for (const id of [`ord_${'0'.repeat(32)}`, 'ord_x']) {
      const r = await read(id);
      expect(r.status).toBe(404);
      expect(r.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Order not found.' });
    }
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
    // the card order waits while its top-up is in review, however long it takes
    now = () => Date.now() + 365 * 86_400_000;
    expect(await advanceOrder(id)).toBe('issued');
  });
  test('bridged but not seen by the Provider past the stuck time: review, and it finishes once credited', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    await force(leg.orderId, ['built', 'landed', 'bridged']);
    now = () => Date.now() + (orderSettings.stuckSec + 60) * 1000;
    expect(await advanceOrder(leg.orderId)).toBe('review');
    // the Provider has the money and may credit it any time: a reason no refund is paid on, looked at again
    expect((await getOrder(leg.orderId))?.reviewReason).toBe('topup_not_credited');
    await mockControl.payTopup(leg.invoiceId);
    await mockControl.creditTopup(leg.invoiceId);
    await advanceOrder(leg.orderId);
    expect(await advanceOrder(leg.orderId)).toBe('fulfilled');
    expect((await getOrder(id))?.status).toBe('fulfilled');
  });
  test('an unpaid top-up expires on its own invoice; the card waits for another', async () => {
    const id = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER });
    now = () => leg.invoiceExpiresAt + MIN;
    expect(await advanceOrder(leg.orderId)).toBe('expired');
    expect(await advanceOrder(id)).toBe('issued');
    // a new one can be built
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
  test('no top-up paid for a year: the card order stays issued and its top-up stays due', async () => {
    const id = await issuedCard();
    now = () => Date.now() + 365 * 86_400_000;
    expect(await advanceOrder(id)).toBe('issued');
    const res = (await (await createApp().request(`/v1/checkout/${id}`)).json()) as {
      progress: { status: string; topup: { due: boolean; available: boolean } };
    };
    expect(res.progress.status).toBe('issued');
    expect(res.progress.topup.due).toBe(true);
    expect(res.progress.topup.available).toBe(true);
  });
  test('issued -> fulfilled needs a credited top-up', () => {
    expect(() => assertTransition('issued', 'fulfilled', 'worker')).toThrow(IllegalTransition);
    expect(() => assertTransition('issued', 'fulfilled', 'owner')).toThrow('credited top-up');
    expect(() => assertTransition('issued', 'fulfilled', 'worker', { topupCredited: true })).not.toThrow();
  });
  test('nothing can reach unfunded: no status, actor or proof moves an order there, and it leads nowhere', () => {
    for (const s of ORDER_STATUSES) expect(TRANSITIONS[s]).not.toContain('unfunded');
    expect(TRANSITIONS.unfunded).toEqual([]);
    const proofs = [{}, { topupCredited: true }, { relayRefund: true }, { attachedPayment: true }];
    for (const s of ORDER_STATUSES)
      for (const actor of ['api', 'worker', 'provider', 'owner'] as const)
        for (const proof of proofs)
          expect(() => assertTransition(s, 'unfunded', actor, proof)).toThrow(IllegalTransition);
  });
  test('the sweep leaves a waiting issued card alone and catches up one whose top-up is already credited', async () => {
    const waiting = await issuedCard();
    const credited = await issuedCard();
    const leg = await createCardTopup({ parentOrderId: credited, buyer: BUYER });
    await force(leg.orderId, ['built', 'landed', 'bridged', 'paid', 'fulfilled']);
    const ids = (await moneyDeps.listActive()).map((r) => r.id);
    expect(ids).not.toContain(waiting);
    expect(ids).toContain(credited);
    expect(await advanceOrder(credited)).toBe('fulfilled');
    expect((await moneyDeps.listActive()).map((r) => r.id)).not.toContain(credited);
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

describe('repeat top-ups (after the first is credited)', () => {
  test('the payer tops the same card up again, twice, each its own payment with its own fee', async () => {
    const id = await loadedCard();
    for (const amount of [30_000_000n, 12_340_000n]) {
      const leg = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: amount });
      const charge = twoStepTopupCharge(amount);
      const fee = kestrelFee(amount, config.KESTREL_FEE_BPS);
      expect(leg.leg).toBe('topup');
      expect(leg.parentOrderId).toBe(id);
      expect(leg.amountMicros).toBe(amount.toString());
      expect(leg.providerFeeMicros).toBe((charge - amount).toString());
      expect(leg.kestrelFeeMicros).toBe(fee.toString());
      expect(decodes(leg).totalOut).toBe(charge + 40_000n + fee);
      await settle(leg);
      // the card order stays fulfilled; it never moves again
      expect((await getOrder(id))?.status).toBe('fulfilled');
    }
    const res = (await (await createApp().request(`/v1/checkout/${id}`)).json()) as {
      progress: { status: string; topup: Record<string, unknown> };
    };
    expect(res.progress.status).toBe('fulfilled');
    expect(res.progress.topup).toMatchObject({ due: false, available: true, credited: 3 });
    // still one card, and the reconcile sees nothing wrong
    expect(await getDb().select().from(cards).where(eq(cards.orderId, id))).toHaveLength(1);
    const report = await runReconcile({ alert: false });
    const legIds = new Set([id, ...(await getDb().select({ id: orders.id }).from(orders)).map((r) => r.id)]);
    const kinds = report.mismatches
      .filter((m) => legIds.has(m.orderId ?? ''))
      .map((m) => m.kind)
      .filter((k) => !k.startsWith('ledger_') && k !== 'claim_without_posting');
    expect(kinds).toEqual([]);
  });
  test('the first top-up is the face value; a repeat names its amount inside the product range in whole cents', async () => {
    const id = await issuedCard();
    await expect(
      createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: FACE + 1_000_000n }),
    ).rejects.toThrow('the amount the card was quoted for on it: 50 USD');
    await settle(await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: FACE }));
    await expect(createCardTopup({ parentOrderId: id, buyer: BUYER })).rejects.toThrow(
      'Enter the amount to put on the card',
    );
    await expect(
      createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 10_005_000n }),
    ).rejects.toThrow('whole cents');
    await expect(
      createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 1_000_000n }),
    ).rejects.toThrow('The smallest top-up is 10 USD.');
    await expect(
      createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 1_000_010_000n }),
    ).rejects.toThrow('The most per top-up is 1000 USD.');
    await expect(
      createCardTopup({ parentOrderId: id, buyer: OTHER, amountMicros: 20_000_000n }),
    ).rejects.toThrow('Order not found');
  });
  test('one open top-up per card still: a second is refused until the open one settles', async () => {
    const id = await loadedCard();
    const a = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 20_000_000n });
    expect(
      (await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 20_000_000n })).orderId,
    ).toBe(a.orderId);
    await expect(
      createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 25_000_000n }),
    ).rejects.toThrow('already open');
  });
  test('per payer per UTC day: every top-up opened today counts, the first is never refused, a repeat past the cap is', async () => {
    cardTopupCaps.payerDayMicros = () => 40_000_000n;
    // the first top-up (50) is above the cap and still builds: it was reserved with the card
    const id = await loadedCard();
    expect(await topupsToday(Date.now(), { payer: BUYER })).toBe(FACE);
    const err = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 10_000_000n }).catch(
      (e) => e as { code: string; message: string; details: unknown },
    );
    expect(err).toMatchObject({
      code: 'VALIDATION',
      message: 'You can top up 0 USD more today.',
      details: { leftMicros: '0' },
    });
    cardTopupCaps.payerDayMicros = () => 80_000_000n;
    await settle(await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 20_000_000n }));
    await expect(
      createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 20_000_000n }),
    ).rejects.toThrow('You can top up 10 USD more today.');
    // the next UTC day starts again: today's top-ups move to yesterday
    await getDb()
      .update(orders)
      .set({ createdAt: new Date(Date.now() - 86_400_000) })
      .where(eq(orders.leg, 'topup'));
    const tomorrow = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 20_000_000n });
    expect(tomorrow.amountMicros).toBe('20000000');
  });
  test('expired and refunded top-ups do not count toward the day', async () => {
    cardTopupCaps.payerDayMicros = () => 80_000_000n;
    const id = await loadedCard();
    const a = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 30_000_000n });
    await getDb().update(orders).set({ status: 'expired' }).where(eq(orders.id, a.orderId));
    const b = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 30_000_000n });
    await getDb().update(orders).set({ status: 'refunded' }).where(eq(orders.id, b.orderId));
    expect(await topupsToday(Date.now(), { payer: BUYER })).toBe(FACE);
    const c = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 30_000_000n });
    expect(c.amountMicros).toBe('30000000');
  });
  test('per org: the cards of one org share a day cap', async () => {
    cardTopupCaps.orgDayMicros = () => 60_000_000n;
    const id = await loadedCard();
    await getDb().update(orders).set({ orgId: 'org_a' }).where(eq(orders.id, id));
    await expect(
      createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 20_000_000n }),
    ).rejects.toThrow('Your organization can top up 10 USD more today.');
    expect(await topupsToday(Date.now(), { orgId: 'org_a' })).toBe(FACE);
    expect(await topupsToday(Date.now(), { orgId: 'org_b' })).toBe(0n);
  });
  test('across everyone: past the global day cap a repeat top-up is refused with what is left', async () => {
    cardTopupCaps.globalDayMicros = () => 70_000_000n;
    const id = await loadedCard();
    const err = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 25_000_000n }).catch(
      (e) => e as { code: string; message: string },
    );
    expect(err).toMatchObject({
      code: 'NO_CAPACITY',
      message: "Card top-ups are near today's limit: 20 USD left for everyone. Try again tomorrow.",
    });
    expect(
      (await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 20_000_000n })).amountMicros,
    ).toBe('20000000');
  });
  test('fee credit carries across repeat top-ups: a refunded one whose fee was kept pays toward the next', async () => {
    const id = await loadedCard();
    const a = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 40_000_000n });
    const aFee = BigInt(a.kestrelFeeMicros);
    expect(aFee).toBe(kestrelFee(40_000_000n, config.KESTREL_FEE_BPS));
    await getDb().update(orders).set({ status: 'refunded' }).where(eq(orders.id, a.orderId));
    await getDb()
      .insert(refunds)
      .values({
        orderId: a.orderId,
        asset: 'USDG',
        amount: BigInt(a.amountIn),
        toAddress: BUYER,
        txHash: `0x${'cd'.repeat(32)}`,
        source: 'relay',
        reason: 'relay_refund',
      });
    const b = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 100_000_000n });
    expect(BigInt(b.kestrelFeeMicros)).toBe(kestrelFee(100_000_000n, config.KESTREL_FEE_BPS) - aFee);
    // once used, the credit is gone: the next top-up pays its whole fee
    await settle(b);
    const c = await createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 20_000_000n });
    expect(BigInt(c.kestrelFeeMicros)).toBe(kestrelFee(20_000_000n, config.KESTREL_FEE_BPS));
  });
  test('while Kestrel winds down a repeat top-up is refused; the first top-up still completes its card', async () => {
    const id = await issuedCard();
    windDownSettings.envClosed = () => true;
    await settle(await createCardTopup({ parentOrderId: id, buyer: BUYER }));
    await expect(
      createCardTopup({ parentOrderId: id, buyer: BUYER, amountMicros: 20_000_000n }),
    ).rejects.toThrow('closed to new orders');
  });
  test('HTTP: POST /v1/checkout/:id/topup with amountUsd builds a repeat top-up; a bad amount is refused', async () => {
    const app = createApp();
    const id = await loadedCard();
    const post = (body: unknown) =>
      app.request(`/v1/checkout/${id}/topup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9' },
        body: JSON.stringify(body),
      });
    expect((await post({ buyer: BUYER, amountUsd: '12.345' })).status).toBe(400);
    const r = await post({ buyer: BUYER, amountUsd: '25.50' });
    expect(r.status).toBe(201);
    const leg = (await r.json()) as { leg: string; parentOrderId: string; fees: { cardMicros: string } };
    expect(leg.leg).toBe('topup');
    expect(leg.parentOrderId).toBe(id);
    expect(leg.fees.cardMicros).toBe('25500000');
  });
});

test('the stored quote copy is unchanged by the worker; GET adds the live progress', async () => {
  const id = await issuedCard();
  expect((await getCheckout(id))?.status).toBe('built');
});

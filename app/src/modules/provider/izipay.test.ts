import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import pino from 'pino';
import { createIzipayMock } from '../../../scripts/fork-run/izipay-mock';
import { createApp } from '../../app';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { logger } from '../../lib/logger';
import { closeRedis, getRedis } from '../../lib/redis';
import { ProductId, QuoteBody } from '../checkout/routes';
import { drainProviderEvents } from '../orders/events';
import { signRequest } from './domain';
import { httpSettings } from './http';
import { checkProviderMode } from './index';
import {
  BalanceFundedError,
  izipayCardDetails,
  izipayProvider,
  izipaySettings,
  izipayTopup,
  izipayTopupState,
} from './izipay';
import {
  NETWORK_FEE_MICROS,
  normalizeInvoice,
  PAN_SHAPED,
  supplierFeeFromResponse,
  supplierFeeOf,
  topupFor,
} from './izipay-domain';
import { cardholderEmailFor, emailHash } from './izipay-emails';
import { liveProvider } from './live';
import { BSC_CHAIN_ID, BSC_USDT } from './mock';
import { ProviderError } from './types';
import { webhookSettings } from './webhooks';

// izipay (D7). No network: either the recorded-response mock (scripts/fork-run/izipay-mock.ts) answers in process
// through httpSettings.fetch, or a fake fetch answers the exact shapes the izipay sandbox gave on 2026-12-09.

// identical signed reads in one second wait for the next second (izipay accepts each signature once)
setDefaultTimeout(30_000);

const usd = (n: number) => BigInt(Math.round(n * 100)) * 10_000n;
const KEY = 'izpk_live_not_a_real_key';
const SECRET = 'izps_not_a_real_secret';
const EMAILS = [
  { slot: 1, email: 'cards1@example.com', active: true },
  { slot: 2, email: 'cards2@example.com', active: true },
];

const savedHttp = { ...httpSettings };
const savedIzi = { ...izipaySettings };
let liveWrites = true;
let pool = { scope: 'test', emails: EMAILS, cardsPerEmail: 0, dailyLimit: 10 };

type Sent = { method: string; path: string; body: unknown; headers: Record<string, string> };
let sent: Sent[] = [];

function useFetch(answer: (s: Sent) => { status: number; body: unknown }) {
  httpSettings.fetch = async (url, init) => {
    const u = new URL(url);
    const s: Sent = {
      method: init.method as string,
      path: u.pathname + u.search,
      body: init.body ? JSON.parse(init.body as string) : undefined,
      headers: init.headers as Record<string, string>,
    };
    sent.push(s);
    const a = answer(s);
    return new Response(JSON.stringify(a.body), { status: a.status });
  };
}
const ok = (data: unknown, status = 200) => ({ status, body: { success: true, data } });
const fail = (status: number, code: string) => ({ status, body: { success: false, error: { code } } });

function useMock() {
  const mock = createIzipayMock({ apiKey: KEY, apiSecret: SECRET });
  httpSettings.fetch = async (url, init) => {
    const u = new URL(url);
    sent.push({ method: init.method as string, path: u.pathname + u.search, body: undefined, headers: {} });
    return mock.fetch(url, init);
  };
  return mock;
}

async function rejects(p: Promise<unknown>, outcome: ProviderError['outcome'], code?: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).outcome).toBe(outcome);
  if (code) expect((err as ProviderError).code).toBe(code);
  return err as ProviderError;
}

const req = (idemKey: string, productId = 'mastercard_online') => ({
  productId,
  amountMicros: usd(50),
  recipientEmail: 'recipient@example.com',
  idemKey,
});
const idem = () => `ord_${crypto.randomUUID().replaceAll('-', '')}`;

beforeEach(async () => {
  const redis = getRedis();
  const keys = await redis.keys('provider:*');
  if (keys.length) await redis.del(...keys);
  sent = [];
  liveWrites = true;
  pool = { scope: 'test', emails: EMAILS, cardsPerEmail: 0, dailyLimit: 10 };
  Object.assign(httpSettings, {
    baseUrl: () => 'https://izipay.me/api/v1',
    apiKey: () => KEY,
    apiSecret: () => SECRET,
    liveWrites: () => liveWrites,
  });
  izipaySettings.pool = () => pool;
});
afterAll(async () => {
  Object.assign(httpSettings, savedHttp);
  Object.assign(izipaySettings, savedIzi);
  await closeDb();
  await closeRedis();
});

describe('izipay fees (rule read from the sandbox 2026-12-09)', () => {
  test('fee and on-card amounts round half up to cents, as izipay answered', () => {
    expect(supplierFeeOf(usd(5.1), 300).feeMicros).toBe(usd(0.15));
    expect(supplierFeeOf(usd(5.5), 300).feeMicros).toBe(usd(0.17));
    expect(supplierFeeOf(usd(5.55), 300).feeMicros).toBe(usd(0.17));
    expect(supplierFeeOf(usd(5.5), 300, 'bsc').onCardMicros).toBe(usd(5.24));
    expect(supplierFeeOf(usd(8.5), 300, 'bsc').onCardMicros).toBe(usd(8.15));
    expect(supplierFeeOf(usd(20), 300, 'trc20').onCardMicros).toBe(usd(17.4));
    expect(NETWORK_FEE_MICROS.bsc).toBe(usd(0.1));
  });
  test('the top-up for a face value is the smallest whole-cent amount that lands it', () => {
    for (const face of [5, 10, 25, 50, 99.99, 250, 1000]) {
      const amount = topupFor(usd(face), 300);
      expect(amount % 10_000n).toBe(0n);
      expect(supplierFeeOf(amount, 300).onCardMicros).toBeGreaterThanOrEqual(usd(face));
      expect(supplierFeeOf(amount - 10_000n, 300).onCardMicros).toBeLessThan(usd(face));
    }
    expect(topupFor(usd(50), 300)).toBe(usd(51.65));
    expect(topupFor(1n, 300)).toBe(usd(5));
  });
  test("izipay's own fee lines are read without floats; a missing line is null", () => {
    expect(
      supplierFeeFromResponse({
        fees: { fee_pct: '3', fee_usd: '0.6', network_fee: '0.1', amount_on_card: '19.3' },
      }),
    ).toEqual({ feeBps: 300, feeMicros: usd(0.6), networkFeeMicros: usd(0.1), onCardMicros: usd(19.3) });
    expect(supplierFeeFromResponse({ fee_pct: '3' })).toBeNull();
  });
});

describe('izipay catalog and quote', () => {
  test('products are the online card types; the quote is issue fee plus the top-up that lands the face value', async () => {
    const catalog = await izipayProvider.catalog();
    expect(catalog.map((p) => p.id)).toEqual(['mastercard_online', 'visa_online']);
    expect(catalog[0]).toMatchObject({ network: 'mastercard', minUsdMicros: usd(5), applePay: false });
    const q = await izipayProvider.quote('mastercard_online', usd(50));
    // live plan: 2.5% top-up commission plus 0.10 USD network fee
    expect(q.wholesaleMicros).toBe(usd(10) + usd(51.38));
    expect(q.feeMicros).toBe(q.wholesaleMicros - usd(50));
    await rejects(izipayProvider.quote('mastercard_online', usd(4.99)), 'rejected', 'AMOUNT_OUT_OF_RANGE');
    await rejects(izipayProvider.quote('nope', usd(50)), 'rejected', 'UNKNOWN_PRODUCT');
    // catalog and quote are local: no izipay call
    expect(sent).toHaveLength(0);
  });
  test('the live Provider is the izipay adapter', () => {
    expect(liveProvider).toBe(izipayProvider);
  });
});

describe('izipay adapter against the recorded-response mock', () => {
  test('invoice on BNB Chain, paid, issued, delivered; the invoice id is the izipay card id', async () => {
    const mock = useMock();
    const key = idem();
    const inv = await izipayProvider.createInvoice(req(key));
    expect(inv.payChain).toBe(BSC_CHAIN_ID);
    expect(inv.payToken).toBe(BSC_USDT);
    expect(inv.payDecimals).toBe(18);
    expect(inv.payAmount).toBe(10n * 10n ** 18n);
    expect(inv.payAddress).toMatch(/^0x[0-9a-f]{40}$/);
    expect(inv.expiresAt.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
    const card = mock.control.state().cards[0];
    expect(card?.card_id).toBe(inv.invoiceId);
    expect(card?.client_card_ref).toBe(key);
    // same key: izipay's idempotent replay, same invoice, no second card
    expect((await izipayProvider.createInvoice(req(key))).invoiceId).toBe(inv.invoiceId);
    expect(mock.control.state().cards).toHaveLength(1);
    expect(await izipayProvider.invoiceState(inv.invoiceId)).toBe('open');
    await rejects(izipayProvider.issue(inv.invoiceId, key), 'rejected', 'INVOICE_NOT_PAID');
    await mock.control.pay(inv.invoiceId);
    expect(await izipayProvider.invoiceState(inv.invoiceId)).toBe('paid');
    expect(await izipayProvider.issue(inv.invoiceId, key)).toEqual({ cardId: inv.invoiceId });
    await rejects(izipayProvider.issue(inv.invoiceId, 'ord_other'), 'rejected', 'CARD_REF_MISMATCH');
    expect(await izipayProvider.status(inv.invoiceId)).toEqual({ status: 'pending', last4: null });
    await mock.control.issue(inv.invoiceId);
    const s = await izipayProvider.status(inv.invoiceId);
    expect(s.status).toBe('delivered');
    expect(s.last4).toMatch(/^\d{4}$/);
    await rejects(izipayProvider.cancel(inv.invoiceId), 'rejected', 'ALREADY_DELIVERED');
    await rejects(izipayProvider.resend(inv.invoiceId), 'not_sent', 'RESEND_UNSUPPORTED');
  });
  test('every card type sold passes the public checkout body, underscores included', async () => {
    const ids = (await izipayProvider.catalog()).map((p) => p.id);
    expect(ids).toContain('visa_online');
    for (const productId of ids) {
      const body = { buyer: `0x${'1'.repeat(40)}`, productId, amountUsd: '50', recipientEmail: 'a@b.co' };
      expect(QuoteBody.safeParse(body).success).toBe(true);
    }
    // the rule still refuses anything that is not a plain id
    expect(ProductId.safeParse('visa online').success).toBe(false);
    expect(ProductId.safeParse('../visa_online').success).toBe(false);
  });
  test('the request is signed once per call and carries the team email, the order key and usdtbsc', async () => {
    useFetch(() =>
      ok(
        {
          card_id: 'card_test_1',
          client_card_ref: 'ord_1',
          issue_status: 'pending_payment',
          payment: {
            payment_id: 'pay_1',
            pay_address: '0x1234567890abcdef1234567890abcdef12345678',
            pay_amount: '10',
            pay_currency: 'usdtbsc',
            expires_at: '2030-01-01T00:00:00Z',
          },
        },
        201,
      ),
    );
    const inv = await izipayProvider.createInvoice(req('ord_1'));
    expect(inv.invoiceId).toBe('card_test_1');
    expect(sent[0]?.path).toBe('/api/v1/cards/issue');
    expect(sent[0]?.body).toEqual({
      cardholder_email: 'cards1@example.com',
      card_type: 'mastercard_online',
      client_card_ref: 'ord_1',
      pay_currency: 'usdtbsc',
    });
    const h = sent[0]?.headers as Record<string, string>;
    expect(h['x-idempotency-key']).toBe('ord_1');
    expect(h.authorization).toBe(`Bearer ${KEY}`);
    expect(h['x-signature']).toBe(
      signRequest(
        SECRET,
        h['x-timestamp'] as string,
        'POST',
        '/api/v1/cards/issue',
        JSON.stringify(sent[0]?.body),
      ),
    );
    // the recipient's email never goes to izipay
    expect(JSON.stringify(sent)).not.toContain('recipient@example.com');
  });
  test('top-up: refused before the card is issued, then a BNB Chain invoice; credited once paid', async () => {
    const mock = useMock();
    const key = idem();
    const inv = await izipayProvider.createInvoice(req(key));
    await rejects(izipayTopup(inv.invoiceId, usd(51.65), `${key}-t`), 'rejected', 'CARD_NOT_READY');
    await mock.control.pay(inv.invoiceId);
    await mock.control.issue(inv.invoiceId);
    await rejects(izipayTopup(inv.invoiceId, usd(4.99), `${key}-t`), 'not_sent', 'BELOW_MINIMUM');
    const t = await izipayTopup(inv.invoiceId, usd(51.65), `${key}-t`);
    expect(t.state).toBe('pending');
    expect(t.invoice?.payChain).toBe(BSC_CHAIN_ID);
    expect(t.invoice?.payAmount).toBe(usd(51.65) * 10n ** 12n);
    expect(await izipayTopupState(t.topupId)).toBe('pending');
    await mock.control.payTopup(t.topupId);
    expect(await izipayTopupState(t.topupId)).toBe('credited');
  });
});

describe('izipay money rules', () => {
  const payment = {
    payment_id: 'pay_1',
    pay_address: '0x1234567890abcdef1234567890abcdef12345678',
    pay_amount: '10',
    pay_currency: 'usdtbsc',
    expires_at: '2030-01-01T00:00:00Z',
  };
  test('writes off: invoice, issue and cancel refuse before any I/O (and before an email is picked)', async () => {
    liveWrites = false;
    useFetch(() => ok({}));
    await rejects(izipayProvider.createInvoice(req('ord_1')), 'not_sent');
    await rejects(izipayProvider.issue('card_1', 'ord_1'), 'not_sent');
    await rejects(izipayProvider.cancel('card_1'), 'not_sent');
    await rejects(izipayTopup('card_1', usd(20), 'k'), 'not_sent');
    expect(sent).toHaveLength(0);
    expect(await getRedis().keys('provider:izipay:*')).toEqual([]);
  });
  test('an answer funded from the izipay balance is refused, on every call that reads one', async () => {
    const balance = async (p: Promise<unknown>) => {
      const e = await rejects(p, 'unknown', 'FUNDED_FROM_BALANCE');
      expect(e).toBeInstanceOf(BalanceFundedError);
    };
    useFetch(() =>
      ok({ card_id: 'c1', issue_status: 'pending_payment', funded_from: 'balance', payment }, 201),
    );
    await balance(izipayProvider.createInvoice(req('ord_1')));
    // a FIRST answer already issued or paid with no invoice was paid from the balance
    useFetch(() => ok({ card_id: 'c1', issue_status: 'issued', card: { last4: '1111' } }, 201));
    await balance(izipayProvider.createInvoice(req('ord_2')));
    useFetch(() => ok({ card_id: 'c1', issue_status: 'paid_pending_issue' }, 201));
    await balance(izipayProvider.createInvoice(req('ord_3')));
    useFetch(() => ok({ card_id: 'c1', issue_status: 'issued', funded_from: 'balance' }));
    await balance(izipayProvider.invoiceState('c1'));
    await balance(izipayProvider.issue('c1', 'ord_1'));
    useFetch(() => ok({ topup_id: 't1', status: 'completed' }, 201));
    await balance(izipayTopup('c1', usd(20), 'k1'));
    useFetch(() => ok({ topup_id: 't1', status: 'completed', funded_from: 'balance' }));
    await balance(izipayTopupState('t1'));
  });
  test('an invoice on another network, with no expiry, or above the issue fee is never payable', async () => {
    useFetch(() =>
      ok({
        card_id: 'c1',
        issue_status: 'pending_payment',
        payment: { ...payment, pay_currency: 'usdttrc20' },
      }),
    );
    await rejects(izipayProvider.createInvoice(req('ord_1')), 'unknown', 'INVOICE_NETWORK_MISMATCH');
    useFetch(() =>
      ok({ card_id: 'c1', issue_status: 'pending_payment', payment: { ...payment, expires_at: undefined } }),
    );
    await rejects(izipayProvider.createInvoice(req('ord_2')), 'unknown', 'NO_INVOICE');
    useFetch(() =>
      ok({ card_id: 'c1', issue_status: 'pending_payment', payment: { ...payment, pay_amount: '10.11' } }),
    );
    await rejects(izipayProvider.createInvoice(req('ord_3')), 'rejected', 'INVOICE_ABOVE_QUOTE');
    useFetch(() =>
      ok({ card_id: 'c1', issue_status: 'pending_payment', payment: { ...payment, pay_amount: '10.1' } }),
    );
    expect((await izipayProvider.createInvoice(req('ord_4'))).payAmount).toBe(10_100_000_000_000_000_000n);
    useFetch(() => ok({ card_id: 'c1', client_card_ref: 'ord_x', issue_status: 'pending_payment', payment }));
    await rejects(izipayProvider.createInvoice(req('ord_5')), 'unknown', 'CARD_REF_MISMATCH');
    expect(() =>
      normalizeInvoice({ ...payment, pay_address: 'TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax' }),
    ).toThrow();
  });
  test('invoice state: open, expired by time or by izipay, paid, failed', async () => {
    useFetch(() => ok({ card_id: 'c1', issue_status: 'pending_payment', payment }));
    expect(await izipayProvider.invoiceState('c1')).toBe('open');
    useFetch(() =>
      ok({
        card_id: 'c1',
        issue_status: 'pending_payment',
        payment: { ...payment, expires_at: '2020-01-01T00:00:00Z' },
      }),
    );
    expect(await izipayProvider.invoiceState('c1')).toBe('expired');
    useFetch(() => ok({ card_id: 'c1', issue_status: 'paid_pending_issue' }));
    expect(await izipayProvider.invoiceState('c1')).toBe('paid');
    useFetch(() => ok({ card_id: 'c1', issue_status: 'refunded' }));
    expect(await izipayProvider.invoiceState('c1')).toBe('failed');
    expect(await izipayProvider.cancel('c1')).toEqual({ refunded: false });
    useFetch(() => ok({ card_id: 'c2', issue_status: 'issued' }));
    await rejects(izipayProvider.invoiceState('c1'), 'unknown', 'CARD_ID_MISMATCH');
    await rejects(izipayProvider.invoiceState('../balance'), 'not_sent', 'BAD_CARD_ID');
  });
  test('izipay error codes: the daily card cap and a closed card type are rejected, pending review is unknown', async () => {
    useFetch(() => fail(429, 'DAILY_LIMIT_REACHED'));
    await rejects(izipayProvider.createInvoice(req('ord_1')), 'rejected', 'DAILY_LIMIT_REACHED');
    useFetch(() => fail(403, 'CARD_TYPE_UNAVAILABLE'));
    await rejects(izipayProvider.createInvoice(req('ord_2')), 'rejected', 'CARD_TYPE_UNAVAILABLE');
    useFetch(() => fail(409, 'TOPUP_PENDING_REVIEW'));
    await rejects(izipayTopup('c1', usd(20), 'k'), 'unknown', 'TOPUP_PENDING_REVIEW');
    useFetch(() => fail(409, 'DUPLICATE_REQUEST'));
    await rejects(izipayTopup('c1', usd(20), 'k'), 'unknown', 'DUPLICATE_REQUEST');
    // a 429 that is not the daily cap is a throttle: cooldown, nothing more is sent for a minute
    useFetch(() => fail(429, 'RATE_LIMITED'));
    await rejects(izipayProvider.invoiceState('c1'), 'unknown');
    const before = sent.length;
    await rejects(izipayProvider.invoiceState('c1'), 'not_sent');
    expect(sent.length).toBe(before);
  });
});

describe('izipay cardholder email pool', () => {
  const pick = (key: string) => cardholderEmailFor(key, pool);
  test('least used active slot, pinned to the order key; a retired slot is never picked', async () => {
    expect((await pick('a')).slot).toBe(1);
    expect((await pick('b')).slot).toBe(2);
    expect((await pick('c')).slot).toBe(1);
    expect(await pick('a')).toEqual({ slot: 1, email: 'cards1@example.com' });
    pool = {
      ...pool,
      emails: [{ ...EMAILS[0], active: false } as (typeof EMAILS)[0], EMAILS[1] as (typeof EMAILS)[0]],
    };
    expect((await pick('d')).slot).toBe(2);
    expect((await pick('e')).slot).toBe(2);
    // the pinned order still gets its own (now retired) email: a replay must send the same one
    expect((await pick('a')).slot).toBe(1);
  });
  test('per-email cap and no active email refuse before any izipay call', async () => {
    pool = { ...pool, cardsPerEmail: 1 };
    await pick('a');
    await pick('b');
    await rejects(pick('c'), 'not_sent', 'NO_CARDHOLDER_EMAIL');
    pool = { ...pool, emails: [], cardsPerEmail: 0 };
    useFetch(() => ok({}));
    await rejects(izipayProvider.createInvoice(req('ord_9')), 'not_sent', 'NO_CARDHOLDER_EMAIL');
    expect(sent).toHaveLength(0);
  });
  test("izipay's cards-per-day limit: new cards stop at it (replays still answer)", async () => {
    pool = { ...pool, dailyLimit: 2 };
    await pick('a');
    await pick('b');
    await rejects(pick('c'), 'not_sent', 'DAILY_CARD_LIMIT');
    expect((await pick('a')).slot).toBe(1);
    const tomorrow = Date.now() + 86_400_000;
    expect((await cardholderEmailFor('c', pool, tomorrow)).slot).toBe(1);
  });
  test('an email changed under issued cards pauses new cards', async () => {
    await pick('a');
    pool = { ...pool, emails: [{ slot: 1, email: 'moved@example.com', active: true }] };
    await rejects(pick('b'), 'not_sent', 'CARDHOLDER_EMAIL_CHANGED');
    // only the hash of an email is kept, never the address
    const stored = await getRedis().hgetall(`provider:izipay:test:email:hash`);
    expect(stored).toEqual({ '1': emailHash('cards1@example.com') });
  });
  test('production refuses live mode with no active cardholder email', () => {
    const base = { nodeEnv: 'production', mode: 'live' as const, apiKey: 'izpk_live_x', liveWrites: false };
    expect(() => checkProviderMode({ ...base, activeEmails: 0 })).toThrow();
    expect(checkProviderMode({ ...base, activeEmails: 1 }).mode).toBe('live');
    expect(() => checkProviderMode({ ...base, apiKey: 'izpk_test_x', activeEmails: 1 })).toThrow();
  });
});

describe('izipay webhooks', () => {
  const app = createApp();
  beforeEach(() => {
    webhookSettings.secret = () => 'whsec_test_only';
  });
  const deliver = (raw: string, signature: string, timestamp = '1800000000') =>
    app.request('/v1/webhooks/provider', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-izipay-signature': signature,
        'x-izipay-timestamp': timestamp,
        'x-izipay-event': 'card.issued',
        'x-izipay-delivery-id': 'dlv_1',
        'x-izipay-attempt': '1',
      },
      body: raw,
    });
  test('as documented: HMAC of the raw body in X-Izipay-Signature; the timestamp header is not signed', async () => {
    const body = JSON.stringify({
      id: 'evt_doc_1',
      type: 'card.issued',
      created: 1_800_000_000,
      data: { card_id: 'card_test_1', client_card_ref: 'ord_1' },
    });
    const good = createHmac('sha256', 'whsec_test_only').update(body).digest('hex');
    expect((await deliver(body, good)).status).toBe(200);
    expect(await (await deliver(body, good, '1800000300')).json()).toEqual({
      received: true,
      duplicate: true,
    });
    expect((await deliver(body.replace('ord_1', 'ord_2'), good)).status).toBe(401);
    expect((await deliver(body, createHmac('sha256', 'other').update(body).digest('hex'))).status).toBe(401);
    expect((await deliver(body, '')).status).toBe(401);
    const stored = await getRedis().lrange('provider:events', 0, -1);
    expect(stored).toHaveLength(1);
    // Kestrel's invoice id is the izipay card id: a card event names both
    expect(JSON.parse(stored[0] as string)).toMatchObject({
      cardId: 'card_test_1',
      invoiceId: 'card_test_1',
    });
  });
});

describe('card numbers and codes stay in memory', () => {
  beforeAll(async () => {
    await runMigrations(config.DATABASE_URL);
  });
  afterEach(async () => {
    await getDb().execute(sql`TRUNCATE provider_events RESTART IDENTITY CASCADE`);
  });
  test('details are relayed, and no card number reaches Redis, Postgres or a log line', async () => {
    // the scan below covers what this test writes: other suites' leftover keys (epoch-ms scores) are not its subject
    await getRedis().flushdb();
    const mock = useMock();
    const sym = pino.symbols.streamSym as unknown as keyof typeof logger;
    const stream = logger[sym] as unknown as { write: (s: string) => void };
    const restore = stream.write;
    let logs = '';
    stream.write = (s: string) => {
      logs += s;
    };
    const level = logger.level;
    logger.level = 'info';
    try {
      const key = idem();
      const inv = await izipayProvider.createInvoice(req(key));
      await mock.control.pay(inv.invoiceId);
      await izipayProvider.issue(inv.invoiceId, key);
      await mock.control.issue(inv.invoiceId);
      const d = await izipayCardDetails(inv.invoiceId);
      expect(d.number).toMatch(PAN_SHAPED);
      expect(d.cvv).toMatch(/^\d{3}$/);
      expect(d.expMonth).toMatch(/^(0[1-9]|1[0-2])$/);
      expect(d.expYear).toMatch(/^\d{4}$/);
      // a careless log of the details or of an izipay answer is redacted
      logger.info({ card: d, details: d }, 'card details read');
      logger.info(d, 'card details read');
      // a webhook carrying a card number and a code (card.otp) stores ids only
      const app = createApp();
      webhookSettings.secret = () => 'whsec_test_only';
      const body = JSON.stringify({
        id: 'evt_pan_1',
        type: 'card.otp',
        created: 1_800_000_000,
        data: { card_id: inv.invoiceId, code: '481516', card: { number: d.number, cvv: d.cvv } },
      });
      const res = await app.request('/v1/webhooks/provider', {
        method: 'POST',
        body,
        headers: { 'x-izipay-signature': createHmac('sha256', 'whsec_test_only').update(body).digest('hex') },
      });
      expect(res.status).toBe(200);
      await drainProviderEvents();
      const redis = getRedis();
      let rdump = '';
      for (const k of await redis.keys('*')) {
        const type = await redis.type(k);
        const v =
          type === 'string'
            ? await redis.get(k)
            : type === 'list'
              ? (await redis.lrange(k, 0, -1)).join('\n')
              : type === 'hash'
                ? JSON.stringify(await redis.hgetall(k))
                : type === 'zset'
                  ? (await redis.zrange(k, '0', '-1')).join('\n')
                  : type === 'set'
                    ? (await redis.smembers(k)).join('\n')
                    : '';
        rdump += `${k}\n${v}\n`;
      }
      const rows = await getDb().execute(sql`select * from provider_events`);
      const pdump = JSON.stringify(rows);
      expect(pdump).toContain('evt_pan_1');
      for (const [name, text] of [
        ['redis', rdump],
        ['postgres', pdump],
        ['logs', logs],
      ] as const) {
        // pino's own "time" field is epoch milliseconds (13 digits), not a card number
        const hit = text.replace(/"time":\d{13},/g, '').match(PAN_SHAPED);
        expect({ name, hit: hit?.[0] ?? null }).toEqual({ name, hit: null });
        expect({ name, code: text.includes('481516') }).toEqual({ name, code: false });
      }
      expect(logs).toContain('[redacted]');
    } finally {
      stream.write = restore;
      logger.level = level;
    }
  });
});

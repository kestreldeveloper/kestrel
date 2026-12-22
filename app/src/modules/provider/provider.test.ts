import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createApp } from '../../app';
import { closeRedis, getRedis } from '../../lib/redis';
import { decimalToUnits, parseProviderJson, providerFee, signRequest, verifyWebhook } from './domain';
import { assertWritesAllowed, baseAllowed, httpSettings, providerRequest } from './http';
import { checkProviderMode } from './index';
import { liveProvider } from './live';
import { BSC_CHAIN_ID, BSC_USDT, mockControl, mockProvider } from './mock';
import { ProviderError } from './types';
import { webhookSettings } from './webhooks';

const usd = (n: number) => BigInt(n) * 1_000_000n;
const idem = () => crypto.randomUUID();

beforeEach(async () => {
  const redis = getRedis();
  const keys = await redis.keys('provider:*');
  if (keys.length) await redis.del(...keys);
});
afterAll(closeRedis);

async function rejects(p: Promise<unknown>, outcome: ProviderError['outcome'], code?: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProviderError);
  expect((err as ProviderError).outcome).toBe(outcome);
  if (code) expect((err as ProviderError).code).toBe(code);
}

describe('domain', () => {
  test('decimal parsing rounds up past the token decimals, never through a float', () => {
    expect(decimalToUnits('50.04', 6)).toBe(50_040_000n);
    expect(decimalToUnits('0.0000001', 6)).toBe(1n);
    expect(() => decimalToUnits('1e3', 6)).toThrow(ProviderError);
    expect(parseProviderJson('{"a":0.1000000000000000000001}')).toEqual({ a: '0.1000000000000000000001' });
  });
  test('fee is bps rounded up plus flat', () => {
    expect(providerFee(usd(50), 250, usd(1))).toBe(2_250_000n);
    expect(providerFee(1n, 1, 0n)).toBe(1n);
  });
  test('webhook HMAC is checked in constant time and refuses bad shapes', () => {
    const body = Buffer.from('{"x":1}');
    const sig = createHmac('sha256', 's').update(body).digest('hex');
    expect(verifyWebhook('s', body, sig)).toBe(true);
    expect(verifyWebhook('s', body, sig.replace(/.$/, '0'))).toBe(sig.endsWith('0'));
    expect(verifyWebhook('', body, sig)).toBe(false);
    expect(verifyWebhook('s', body, 'zz')).toBe(false);
  });
});

describe('mock provider', () => {
  test('catalog, quote, invoice, pay, issue, deliver', async () => {
    const catalog = await mockProvider.catalog();
    expect(catalog.length).toBeGreaterThan(0);
    const q = await mockProvider.quote('visa-us-virtual', usd(50));
    expect(q.wholesaleMicros).toBe(usd(50) + 2_250_000n);
    const key = idem();
    const inv = await mockProvider.createInvoice({
      productId: 'visa-us-virtual',
      amountMicros: usd(50),
      recipientEmail: 'a@example.com',
      idemKey: key,
    });
    expect(inv.payChain).toBe(BSC_CHAIN_ID);
    expect(inv.payToken).toBe(BSC_USDT);
    expect(inv.payAmount).toBe(q.wholesaleMicros * 10n ** 12n);
    expect(inv.expiresAt.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
    // same idempotency key, same invoice
    const again = await mockProvider.createInvoice({
      productId: 'visa-us-virtual',
      amountMicros: usd(50),
      recipientEmail: 'a@example.com',
      idemKey: key,
    });
    expect(again.invoiceId).toBe(inv.invoiceId);
    await rejects(mockProvider.issue(inv.invoiceId, idem()), 'rejected', 'INVOICE_NOT_PAID');
    await mockControl.markPaid(inv.invoiceId);
    expect(await mockProvider.invoiceState(inv.invoiceId)).toBe('paid');
    const k = idem();
    const { cardId } = await mockProvider.issue(inv.invoiceId, k);
    expect((await mockProvider.issue(inv.invoiceId, k)).cardId).toBe(cardId);
    expect((await mockProvider.issue(inv.invoiceId, idem())).cardId).toBe(cardId);
    expect(await mockProvider.status(cardId)).toEqual({ status: 'pending', last4: null });
    await rejects(mockProvider.resend(cardId), 'rejected', 'CARD_NOT_DELIVERED');
    await mockControl.deliver(cardId, '1234');
    expect(await mockProvider.status(cardId)).toEqual({ status: 'delivered', last4: '1234' });
    await mockProvider.resend(cardId);
    await rejects(mockProvider.cancel(cardId), 'rejected', 'ALREADY_DELIVERED');
  });
  test('cancel only before delivery, and twice is still one refund', async () => {
    const inv = await mockProvider.createInvoice({
      productId: 'mastercard-global-virtual',
      amountMicros: usd(20),
      recipientEmail: 'b@example.com',
      idemKey: idem(),
    });
    await mockControl.markPaid(inv.invoiceId);
    const { cardId } = await mockProvider.issue(inv.invoiceId, idem());
    expect(await mockProvider.cancel(cardId)).toEqual({ refunded: true });
    expect(await mockProvider.cancel(cardId)).toEqual({ refunded: true });
    expect((await mockProvider.status(cardId)).status).toBe('cancelled');
  });
  test('amounts outside the product range and unknown products are refused', async () => {
    await rejects(mockProvider.quote('visa-us-virtual', usd(5)), 'rejected', 'AMOUNT_OUT_OF_RANGE');
    await rejects(mockProvider.quote('nope', usd(50)), 'rejected', 'UNKNOWN_PRODUCT');
  });
  test('racing invoices with one key give one invoice', async () => {
    const key = idem();
    const req = {
      productId: 'visa-us-virtual',
      amountMicros: usd(30),
      recipientEmail: 'c@example.com',
      idemKey: key,
    };
    const all = await Promise.all([1, 2, 3, 4].map(() => mockProvider.createInvoice(req)));
    expect(new Set(all.map((i) => i.invoiceId)).size).toBe(1);
  });
});

describe('mode and live safety', () => {
  test('production refuses the mock, sandbox keys and a missing key', () => {
    const base = { nodeEnv: 'production', liveWrites: false };
    expect(() => checkProviderMode({ ...base, mode: 'mock', apiKey: '' })).toThrow();
    expect(() => checkProviderMode({ ...base, mode: 'live', apiKey: 'sk_test_abc' })).toThrow();
    expect(() => checkProviderMode({ ...base, mode: 'live', apiKey: '' })).toThrow();
    expect(checkProviderMode({ ...base, mode: 'live', apiKey: 'sk_live_abc' }).sandboxKey).toBe(false);
    expect(
      checkProviderMode({ nodeEnv: 'development', mode: 'mock', apiKey: '', liveWrites: true }).writes,
    ).toBe(false);
  });
  test('the sandbox runs the mock in production, and nothing else', () => {
    const base = { nodeEnv: 'production', liveWrites: false, sandbox: true };
    expect(checkProviderMode({ ...base, mode: 'mock', apiKey: '' }).mode).toBe('mock');
    expect(() => checkProviderMode({ ...base, mode: 'live', apiKey: 'sk_live_abc' })).toThrow();
    expect(() => checkProviderMode({ ...base, mode: 'live', apiKey: 'sk_test_abc' })).toThrow();
    expect(() => checkProviderMode({ ...base, mode: 'mock', apiKey: 'sk_live_abc' })).toThrow();
    expect(() => checkProviderMode({ ...base, mode: 'mock', apiKey: '', liveWrites: true })).toThrow();
  });
  test('live provider (izipay, D7): writes off refuses invoice, issue and cancel first', async () => {
    expect(liveProvider.kind).toBe('live');
    await rejects(
      liveProvider.createInvoice({
        productId: 'mastercard_online',
        amountMicros: usd(50),
        recipientEmail: 'a@example.com',
        idemKey: 'ord_1',
      }),
      'not_sent',
    );
    await rejects(liveProvider.cancel('card_1'), 'not_sent');
    const err = await liveProvider.issue('inv_1', 'k').catch((e: ProviderError) => e);
    expect((err as ProviderError).reason).toBe('writes_off');
    expect(() => assertWritesAllowed()).toThrow(ProviderError);
  });
  test('only https, or loopback http on a fork chain outside production', () => {
    const fork = { nodeEnv: 'development', chainId: 31337 };
    expect(baseAllowed(new URL('https://p.example/api'), { nodeEnv: 'production', chainId: 4663 })).toBe(
      true,
    );
    expect(baseAllowed(new URL('http://127.0.0.1:9000'), fork)).toBe(true);
    expect(baseAllowed(new URL('http://127.0.0.1:9000'), { ...fork, nodeEnv: 'production' })).toBe(false);
    expect(baseAllowed(new URL('http://127.0.0.1:9000'), { ...fork, chainId: 4663 })).toBe(false);
    expect(baseAllowed(new URL('http://p.example'), fork)).toBe(false);
  });
});

describe('signed client', () => {
  const saved = { ...httpSettings };
  const calls: { url: string; init: RequestInit }[] = [];
  const respond = (status: number, body: unknown) => {
    httpSettings.fetch = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status });
    };
  };
  beforeEach(() => {
    calls.length = 0;
    httpSettings.baseUrl = () => 'https://provider.example/api/v1';
    httpSettings.apiKey = () => 'sk_live_x';
    httpSettings.apiSecret = () => 'secret';
  });
  afterAll(() => Object.assign(httpSettings, saved));

  test('signs timestamp, method, path and body, and returns data', async () => {
    respond(200, { success: true, data: { amount: 12.5 } });
    expect(await providerRequest('POST', '/cards', '{"a":1}', 'idem-1')).toEqual({ amount: '12.5' });
    const h = calls[0]?.init.headers as Record<string, string>;
    expect(calls[0]?.url).toBe('https://provider.example/api/v1/cards');
    expect(h['x-signature']).toBe(
      signRequest('secret', h['x-timestamp'] as string, 'POST', '/api/v1/cards', '{"a":1}'),
    );
    expect(h['x-idempotency-key']).toBe('idem-1');
    expect(calls[0]?.init.redirect).toBe('error');
  });
  test('4xx is rejected, 5xx and in-flight codes are unknown, 429 cools down', async () => {
    respond(422, { success: false, error: { code: 'BAD_AMOUNT' } });
    await rejects(providerRequest('GET', '/a'), 'rejected', 'BAD_AMOUNT');
    respond(503, {});
    await rejects(providerRequest('GET', '/b'), 'unknown');
    respond(409, { success: false, error: { code: 'DUPLICATE_REQUEST' } });
    await rejects(providerRequest('GET', '/c'), 'unknown', 'DUPLICATE_REQUEST');
    respond(429, {});
    await rejects(providerRequest('GET', '/d'), 'unknown');
    respond(200, { success: true, data: {} });
    await rejects(providerRequest('GET', '/e'), 'not_sent');
  });
  test('a body without success:true is never trusted', async () => {
    respond(200, { data: { ok: 1 } });
    await rejects(providerRequest('GET', '/f'), 'unknown');
  });
  test('no keys or a plain-http base sends nothing', async () => {
    respond(200, { success: true, data: {} });
    httpSettings.apiKey = () => '';
    await rejects(providerRequest('GET', '/g'), 'not_sent');
    httpSettings.apiKey = () => 'sk_live_x';
    httpSettings.baseUrl = () => 'http://provider.example';
    await rejects(providerRequest('GET', '/h'), 'not_sent');
    expect(calls.length).toBe(0);
  });
  test('a base URL that does not parse is a setup problem, not a call to try again', async () => {
    httpSettings.apiKey = () => 'sk_live_x';
    httpSettings.baseUrl = () => 'izipay.me/api/v1';
    await expect(providerRequest('GET', '/i')).rejects.toMatchObject({
      outcome: 'not_sent',
      reason: 'invalid_response',
      code: 'BAD_BASE_URL',
    });
  });
  test('the rate budget refuses past the per-minute limit', async () => {
    respond(200, { success: true, data: {} });
    const savedRate = httpSettings.ratePerMin;
    const savedReserve = httpSettings.fulfilReservePerMin;
    const savedFloor = httpSettings.expiryFloorPerMin;
    httpSettings.ratePerMin = () => 2;
    httpSettings.fulfilReservePerMin = () => 0;
    httpSettings.expiryFloorPerMin = () => 0;
    await providerRequest('GET', '/r1');
    await providerRequest('GET', '/r2');
    await rejects(providerRequest('GET', '/r3'), 'not_sent');
    httpSettings.ratePerMin = savedRate;
    httpSettings.fulfilReservePerMin = savedReserve;
    httpSettings.expiryFloorPerMin = savedFloor;
  });
});

describe('webhook route', () => {
  const app = createApp();
  const sign = (body: string) => createHmac('sha256', 'whsec').update(body).digest('hex');
  const post = (body: string, sig = sign(body)) =>
    app.request('/v1/webhooks/provider', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', 'x-provider-signature': sig },
    });
  beforeEach(() => {
    webhookSettings.secret = () => 'whsec';
  });

  test('bad signature 401, bad event 400, too large 413', async () => {
    expect((await post('{"id":"e1","type":"card.delivered"}', 'a'.repeat(64))).status).toBe(401);
    expect((await post('{"id":"../x","type":"card.delivered"}')).status).toBe(400);
    expect((await post(`{"id":"e1","type":"x","pad":"${'a'.repeat(70_000)}"}`)).status).toBe(413);
  });
  test('same event twice is one record; a different payload for the id is 409', async () => {
    const body =
      '{"id":"evt_1","type":"card.delivered","data":{"card_id":"card_9","pan":"4111111111111111"}}';
    const first = await post(body);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ received: true, duplicate: false });
    expect(await (await post(body)).json()).toEqual({ received: true, duplicate: true });
    expect((await post('{"id":"evt_1","type":"card.failed"}')).status).toBe(409);
    const stored = await getRedis().lrange('provider:events', 0, -1);
    expect(stored.length).toBe(1);
    expect(stored[0]).not.toContain('4111');
    expect(JSON.parse(stored[0] as string).cardId).toBe('card_9');
  });
  test('no secret configured refuses everything', async () => {
    webhookSettings.secret = () => '';
    expect((await post('{"id":"e2","type":"card.delivered"}')).status).toBe(401);
  });
});

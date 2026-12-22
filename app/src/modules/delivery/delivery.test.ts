import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { createApp } from '../../app';
import { config, loadConfig } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { cardLinks, cards, orders } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { batchKeySettings } from '../batches/crypto';
import { emailHashOf } from '../batches/rows';
import { getProvider } from '../provider';
import { linkToken } from './crypto';
import { mailSettings } from './mailer';
import { CODE_TRIES, cardLink, deliverySettings, saveRecipient, sendCardLinks } from './service';
import { cardCodeMail, cardReadyMail } from './templates';

const EMAIL = 'recipient@example.com';
const CARD = { number: '4000000000004242', expMonth: '12', expYear: '2030', cvv: '123' };
const saved = { mail: { ...mailSettings }, key: batchKeySettings.key, delivery: { ...deliverySettings } };
const realDetails = getProvider().details;
type Sent = { to: string[]; subject: string; text: string; html: string; idem: string | undefined };
let mails: Sent[] = [];
let mailStatus = 200;
let detailCalls = 0;
const app = createApp();

const id = () => `ord_${crypto.randomUUID().replaceAll('-', '')}`;

async function order(
  status: 'built' | 'issued' | 'fulfilled' | 'expired',
  cardStatus: 'pending' | 'delivered',
) {
  const orderId = id();
  await getDb()
    .insert(orders)
    .values({
      id: orderId,
      status,
      payerAddress: `0x${'1'.repeat(40)}`,
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      providerFeeMicros: 0n,
      relayFeeMicros: 0n,
      kestrelFeeMicros: 0n,
      amountIn: 1n,
      total: 1n,
      totalMicros: 1n,
      maxTotalMicros: 1n,
      originChain: 4663,
      originAsset: 'USDG',
      relayRequestId: orderId,
      providerInvoiceId: orderId,
      invoiceExpiresAt: new Date(),
      lockedUntil: new Date(),
      recipientEmailHash: emailHashOf(EMAIL),
    });
  await getDb()
    .insert(cards)
    .values({
      orderId,
      providerCardId: `card_${orderId}`,
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      status: cardStatus,
      last4: '4242',
    });
  await saveRecipient(orderId, EMAIL);
  return orderId;
}

const post = async (path: string, body: unknown) => {
  const res = await app.request(`/v1/card-link/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as Record<string, unknown> };
};
const codeOf = () => /\b(\d{6})\b/.exec(mails.at(-1)?.text ?? '')?.[1] as string;
const linkRow = async (orderId: string) =>
  (await getDb().select().from(cardLinks).where(eq(cardLinks.orderId, orderId)))[0];

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  await getDb().execute(sql`TRUNCATE card_links, cards, orders RESTART IDENTITY CASCADE`);
  const redis = getRedis();
  const keys = [...(await redis.keys('delivery:*')), ...(await redis.keys('rl:*'))];
  if (keys.length) await redis.del(...keys);
  mails = [];
  mailStatus = 200;
  detailCalls = 0;
  batchKeySettings.key = () => 'ab'.repeat(32);
  mailSettings.apiKey = () => 'test-only';
  mailSettings.from = () => 'Kestrel <cards@example.com>';
  mailSettings.fetch = async (_url, init) => {
    const b = JSON.parse(String(init.body));
    mails.push({ ...b, idem: (init.headers as Record<string, string>)['idempotency-key'] });
    return new Response('{}', { status: mailStatus });
  };
  getProvider().details = async () => {
    detailCalls++;
    return CARD;
  };
});
afterEach(() => {
  Object.assign(mailSettings, saved.mail);
  Object.assign(deliverySettings, saved.delivery);
  batchKeySettings.key = saved.key;
  getProvider().details = realDetails;
});
afterAll(closeRedis);
afterAll(closeDb);

describe('sending the private link', () => {
  test('only a loaded card is announced, once, straight to its recipient; the email holds no card data', async () => {
    const ready = await order('fulfilled', 'delivered');
    const unloaded = await order('issued', 'delivered');
    await order('fulfilled', 'pending');
    expect((await linkRow(ready))?.emailEnc).not.toContain('recipient');
    expect(await sendCardLinks()).toBe(1);
    expect(await sendCardLinks()).toBe(0);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.to).toEqual([EMAIL]);
    expect(mails[0]?.text).toContain(cardLink(ready));
    const mail = mails[0] as Sent;
    // both versions carry the link, the amount and the network, and never a card digit
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain(cardLink(ready));
      expect(body).toContain('$50.00 prepaid Visa');
      expect(body).toContain('this address was given for the card');
      // whoever orders types the address: it never comes back in the body
      expect(body).not.toContain(EMAIL);
      expect(body).not.toContain('4242');
      expect(body).not.toMatch(/someone sent you/i);
    }
    expect(mail.subject).toBe('Kestrel order complete: your Visa card is ready');
    // the secret is behind '#', so it is never part of a request line
    expect(new URL(cardLink(ready)).pathname + new URL(cardLink(ready)).search).toBe('/card');
    const row = await linkRow(ready);
    expect(row?.emailEnc).toBeNull();
    expect(row?.sentAt).not.toBeNull();
    expect((await linkRow(unloaded))?.emailEnc).not.toBeNull();
  });
  test('a mail failure keeps the recipient and retries later with the same link and idempotency key', async () => {
    const o = await order('fulfilled', 'delivered');
    mailStatus = 500;
    expect(await sendCardLinks()).toBe(0);
    expect((await linkRow(o))?.emailEnc).not.toBeNull();
    expect((await linkRow(o))?.attempts).toBe(1); // it was tried, not skipped as not yet due
    mailStatus = 200;
    expect(await sendCardLinks()).toBe(0); // backing off
    deliverySettings.now = () => Date.now() + 3_600_000;
    expect(await sendCardLinks()).toBe(1);
    expect(mails[1]).toEqual(mails[0] as Sent);
  });
  test('an order that ended forgets its recipient, even with mail off', async () => {
    const o = await order('expired', 'pending');
    mailSettings.apiKey = () => '';
    await sendCardLinks();
    expect((await linkRow(o))?.emailEnc).toBeNull();
    expect(mails).toHaveLength(0);
  });
});

describe('what the emails say', () => {
  test('a link with markup in it stays a link, and a large amount is written like on the site', () => {
    const mail = cardReadyMail({
      orderId: id(),
      productId: 'mastercard_online',
      amountMicros: 1_234_560_000n,
      link: 'https://get-kestrel.com/card#"><img src=x>',
    });
    expect(mail.html).not.toContain('<img src=x>');
    expect(mail.html).toContain('$1,234.56 prepaid Mastercard');
  });
  test('a product we have no name for is still a card', () => {
    const mail = cardReadyMail({
      orderId: id(),
      productId: 'other_online',
      amountMicros: 5_000_000n,
      link: 'https://get-kestrel.com/card#ord_1.token',
    });
    expect(mail.subject).toBe('Kestrel order complete: your prepaid card is ready');
    expect(mail.text).toContain('the $5.00 prepaid card ordered on Kestrel');
  });
  test('the code email has the code in both versions, and images come from our own site only', () => {
    const mail = cardCodeMail('012345');
    expect(mail.text).toContain('012345');
    expect(mail.html).toContain('>012345<');
    for (const [, src] of mail.html.matchAll(/src="([^"]+)"/g))
      expect(src?.startsWith(`${config.CARD_LINK_ORIGIN}/brand/`)).toBe(true);
  });
});

describe('opening the card', () => {
  test('link, own address, code, card; nothing about the card is stored and nothing is cacheable', async () => {
    const orderId = await order('fulfilled', 'delivered');
    const link = { orderId, token: linkToken(orderId) };
    expect((await post('code', { ...link, email: ' Recipient@Example.com ' })).status).toBe(202);
    const code = codeOf();
    const opened = await post('open', { ...link, code });
    expect(opened.status).toBe(200);
    expect(opened.body.card).toEqual({
      productId: 'visa-us-virtual',
      last4: '4242',
      amountMicros: '50000000',
    });
    expect(detailCalls).toBe(0);
    const seen = await post('details', { session: opened.body.session });
    expect(seen.body).toEqual(CARD);
    expect(seen.headers.get('cache-control')).toBe('no-store');
    // a code works once
    expect((await post('open', { ...link, code })).status).toBe(400);
    // neither the number, the code nor the raw session is in Redis
    const redis = getRedis();
    let dump = '';
    for (const k of await redis.keys('*')) {
      const type = await redis.type(k);
      dump += `${k} ${type === 'hash' ? JSON.stringify(await redis.hgetall(k)) : type === 'string' ? await redis.get(k) : ''}\n`;
    }
    expect(dump).not.toContain(CARD.number);
    expect(dump).not.toContain(String(opened.body.session));
  });
  test('a card loaded more than once shows everything put on it, and no load that did not arrive', async () => {
    const orderId = await order('fulfilled', 'delivered');
    const [card] = await getDb().select().from(orders).where(eq(orders.id, orderId));
    if (!card) throw new Error('no order');
    const load = (status: 'fulfilled' | 'expired', amountMicros: bigint) => {
      const legId = id();
      return {
        ...card,
        id: legId,
        relayRequestId: legId,
        providerInvoiceId: legId,
        status,
        amountMicros,
        leg: 'topup' as const,
        parentOrderId: orderId,
      };
    };
    await getDb()
      .insert(orders)
      .values([load('fulfilled', 50_000_000n), load('fulfilled', 100_000_000n), load('expired', 7_000_000n)]);
    const link = { orderId, token: linkToken(orderId) };
    await post('code', { ...link, email: EMAIL });
    const opened = await post('open', { ...link, code: codeOf() });
    expect(opened.body.card).toMatchObject({ amountMicros: '150000000' });
  });
  test('the buyer has the order id but not the link: a wrong or borrowed token opens nothing and sends nothing', async () => {
    const orderId = await order('fulfilled', 'delivered');
    const other = await order('fulfilled', 'delivered');
    for (const token of ['', 'x'.repeat(43), linkToken(other)])
      expect((await post('code', { orderId, token, email: EMAIL })).status).toBe(404);
    expect(mails).toHaveLength(0);
  });
  test('a leaked link cannot redirect the code to another address', async () => {
    const orderId = await order('fulfilled', 'delivered');
    const r = await post('code', { orderId, token: linkToken(orderId), email: 'thief@example.com' });
    expect(r.status).toBe(400);
    expect(mails).toHaveLength(0);
  });
  test('five wrong codes burn the code, even under parallel guesses', async () => {
    const orderId = await order('fulfilled', 'delivered');
    const link = { orderId, token: linkToken(orderId) };
    deliverySettings.newCode = () => '123456';
    await post('code', { ...link, email: EMAIL });
    await Promise.all(Array.from({ length: CODE_TRIES }, () => post('open', { ...link, code: '000000' })));
    expect((await post('open', { ...link, code: '123456' })).status).toBe(400);
  });
  test("one card's code does not open another card", async () => {
    const a = await order('fulfilled', 'delivered');
    const b = await order('fulfilled', 'delivered');
    await post('code', { orderId: a, token: linkToken(a), email: EMAIL });
    const code = codeOf();
    expect((await post('open', { orderId: b, token: linkToken(b), code })).status).toBe(400);
  });
  test('at most five codes an hour per card', async () => {
    const orderId = await order('fulfilled', 'delivered');
    const link = { orderId, token: linkToken(orderId), email: EMAIL };
    for (let i = 0; i < 5; i++) expect((await post('code', link)).status).toBe(202);
    expect((await post('code', link)).status).toBe(429);
    expect(mails).toHaveLength(5);
  });
  test('a made-up session, an ended session and an unloaded card read nothing', async () => {
    expect((await post('details', { session: 'A'.repeat(43) })).status).toBe(401);
    const orderId = await order('fulfilled', 'delivered');
    const link = { orderId, token: linkToken(orderId) };
    await post('code', { ...link, email: EMAIL });
    const { session } = (await post('open', { ...link, code: codeOf() })).body;
    await getDb().update(orders).set({ status: 'issued' }).where(eq(orders.id, orderId));
    expect((await post('details', { session })).status).toBe(404);
    const keys = await getRedis().keys('delivery:session:*');
    await getRedis().del(...keys);
    expect((await post('details', { session })).status).toBe(401);
    expect(detailCalls).toBe(0);
  });
});

test('production refuses live card writes when cards could not be delivered', () => {
  const env = {
    DATABASE_URL: config.DATABASE_URL,
    REDIS_URL: config.REDIS_URL,
    NODE_ENV: 'production',
    PROVIDER_LIVE_WRITES: 'true',
  };
  const names = (e: Record<string, string>) => {
    try {
      loadConfig(e);
      return [];
    } catch (err) {
      return (err as { variables: string[] }).variables;
    }
  };
  expect(names(env)).toEqual(['BATCH_EMAIL_KEY', 'MAIL_API_KEY', 'MAIL_FROM']);
  expect(
    names({ ...env, BATCH_EMAIL_KEY: 'ab'.repeat(32), MAIL_API_KEY: 'x', MAIL_FROM: 'a@example.com' }),
  ).toEqual([]);
});

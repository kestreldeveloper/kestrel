// Unpaid quotes used up izipay's cards-per-day limit: each public quote opens an izipay card, so three networks (or
// fifty visitors) closed sales until 00:00 UTC, with "provider unavailable" as the only sign. Now one network gets a
// share of the day, a part of it is kept for buyers who paid before, the owner is alerted once at 70% and once when it
// is full, and the buyer reads "sold out for today". A slot comes back only when its request never left this server.
// The real izipay adapter with a fake fetch, the fork run's Relay stand-in; nothing leaves the process.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import type { Hex } from 'viem';
import { installRelayMock, type RelayMock } from '../../../scripts/fork-run/relay-mock';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { orders } from '../../db/schema';
import { alertSettings, resetLocalAlertMarkers } from '../../lib/alerts';
import { AppError } from '../../lib/errors';
import { closeRedis, getRedis } from '../../lib/redis';
import { orgPaidKey, velocityKey, velocitySettings } from '../fraud/velocity';
import { httpSettings } from '../provider/http';
import { izipayProvider, izipaySettings } from '../provider/izipay';
import { type InvoiceRequest, ProviderError } from '../provider/types';
import { checkoutSettings, createCheckout } from './service';

const FEE_SAFE = '0x3333333333333333333333333333333333333333';
const saved = {
  checkout: { ...checkoutSettings },
  http: { ...httpSettings },
  izipay: { ...izipaySettings },
  velocity: { ...velocitySettings },
  alert: { ...alertSettings },
};
let relay: RelayMock;
let daily: Record<string, string | number>;
/** The client_card_ref of every issue request izipay received. */
let issued: string[];
let answer: 'ok' | 'daily_limit' | 'lost';
let alerts: string[];
let n = 0;

const wallet = (i: number) => `0x${i.toString(16).padStart(40, 'a')}` as Hex;

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  await getDb().execute(
    sql`TRUNCATE payment_claims, payment_hints, audit_log, refunds, receipts, ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
  );
  const redis = getRedis();
  for (const p of ['checkout:*', 'provider:*', 'fraud:vel:*', 'relay:*', 'upstream:*', 'rl:*', 'alert:*']) {
    const keys = await redis.keys(p);
    if (keys.length) await redis.del(...keys);
  }
  resetLocalAlertMarkers();
  issued = [];
  alerts = [];
  answer = 'ok';
  daily = { scope: 'test', limit: 20, netPct: 10, net48Pct: 15, paidOrgPct: 50, paidReservePct: 0 };
  relay = installRelayMock(async () => 300_000_000_000n, config.USDG_ADDRESS);
  checkoutSettings.feeSafe = () => FEE_SAFE;
  checkoutSettings.provider = () => izipayProvider;
  izipaySettings.daily = () => daily as never;
  const wide = { cards: 10_000, usd: 10n ** 13n };
  const limits = saved.velocity.limits();
  velocitySettings.limits = () => ({
    ...limits,
    wallet: wide,
    ip: wide,
    email: wide,
    unpaidPerHour: 10_000,
  });
  Object.assign(httpSettings, {
    baseUrl: () => 'https://izipay.me/api/v1',
    apiKey: () => 'izpk_live_not_a_real_key',
    apiSecret: () => 'izps_not_a_real_secret',
    liveWrites: () => true,
  });
  httpSettings.fetch = async (_url, init) => {
    const ref = JSON.parse(init.body as string).client_card_ref as string;
    issued.push(ref);
    if (answer === 'lost') throw new Error('connection reset');
    if (answer === 'daily_limit')
      return Response.json({ success: false, error: { code: 'DAILY_LIMIT_REACHED' } }, { status: 429 });
    return Response.json({
      success: true,
      data: {
        card_id: `card_${ref}`,
        client_card_ref: ref,
        issue_status: 'pending_payment',
        payment: {
          payment_id: `pay_${ref}`,
          pay_address: '0x5555555555555555555555555555555555555555',
          pay_amount: '10.100000',
          pay_currency: 'usdtbsc',
          network: 'bsc',
          expires_at: new Date(Date.now() + 1_800_000).toISOString(),
        },
      },
    });
  };
  alertSettings.url = 'http://alerts.test/hook';
  alertSettings.fetch = async (_url, init) => {
    alerts.push(JSON.parse(init.body as string).text as string);
    return new Response('ok');
  };
});
afterEach(() => {
  relay.restore();
  Object.assign(checkoutSettings, saved.checkout);
  Object.assign(httpSettings, saved.http);
  Object.assign(izipaySettings, saved.izipay);
  Object.assign(velocitySettings, saved.velocity);
  Object.assign(alertSettings, saved.alert);
});
afterAll(closeRedis);
afterAll(closeDb);

const quote = (ip: string, buyer: Hex = wallet(++n)) =>
  createCheckout({
    buyer,
    productId: 'mastercard_online',
    amountMicros: 50_000_000n,
    recipientEmail: `r${++n}@example.com`,
    ip,
  });
const refused = async (p: Promise<unknown>): Promise<AppError> => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(AppError);
  return e as AppError;
};
const invoice = (idemKey: string, client?: unknown) =>
  izipayProvider.createInvoice({
    productId: 'mastercard_online',
    amountMicros: 50_000_000n,
    recipientEmail: 'r@example.com',
    idemKey,
    ...(client ? { client } : {}),
  } as InvoiceRequest);
const outcome = async (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => (e instanceof ProviderError ? `${e.outcome} ${e.code ?? e.reason}` : String(e)),
  );
const settled = async (want: number) => {
  for (let i = 0; i < 40 && alerts.length < want; i++) await Bun.sleep(25);
  await Bun.sleep(50);
};

describe('one client network', () => {
  test('gets its share of the day, then a clear answer; other networks still buy', async () => {
    await quote('203.0.113.1');
    await quote('203.0.113.1');
    const e = await refused(quote('203.0.113.1'));
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.message).toContain('your network');
    expect(issued).toHaveLength(2);
    await quote('203.0.113.2');
  });
  test('an IPv6 client is its /64, and every /64 of one /48 shares a second cap', async () => {
    await quote('2001:db8:1:1::1');
    await quote('2001:db8:1:1:ffff::2');
    expect((await refused(quote('2001:db8:1:1::3'))).code).toBe('RATE_LIMITED');
    await quote('2001:db8:1:2::1');
    expect((await refused(quote('2001:db8:1:3::1'))).code).toBe('RATE_LIMITED');
    await quote('2001:db8:2:1::1');
  });
});

describe('the day', () => {
  test('full: "sold out for today", and a part stays for a wallet that has paid before', async () => {
    daily = { ...daily, limit: 4, netPct: 100, net48Pct: 100, paidReservePct: 25 };
    const before = await quote('203.0.113.1', wallet(1));
    await getDb().update(orders).set({ landedAt: new Date() }).where(eq(orders.id, before.orderId));
    await quote('203.0.113.2');
    await quote('203.0.113.3');
    const e = await refused(quote('203.0.113.4'));
    expect([e.code, e.status]).toEqual(['NO_CAPACITY', 503]);
    expect(e.message).toContain('sold out for today');
    await quote('203.0.113.5', wallet(1));
    expect((await refused(quote('203.0.113.5', wallet(1)))).code).toBe('NO_CAPACITY');
    expect(issued).toHaveLength(4);
  });
  test('a sold-out answer does not use up the buyer own limits', async () => {
    daily = { ...daily, limit: 1 };
    await quote('203.0.113.1');
    await refused(quote('203.0.113.2', wallet(77)));
    expect(await getRedis().zcard(velocityKey('w', wallet(77)))).toBe(0);
  });
  test('izipay itself says its daily limit is reached: the same answer, and the slot stays counted', async () => {
    daily = { ...daily, limit: 1 };
    answer = 'daily_limit';
    const e = await refused(quote('203.0.113.1'));
    expect(e.code).toBe('NO_CAPACITY');
    expect(e.message).toContain('sold out for today');
    answer = 'ok';
    expect(await outcome(invoice('other'))).toBe('not_sent DAILY_CARD_LIMIT');
  });
  test('alerts once at 70% and once when it is full', async () => {
    daily = { ...daily, limit: 10 };
    for (let i = 0; i < 6; i++) await invoice(`k${i}`);
    await settled(0);
    expect(alerts).toHaveLength(0);
    await invoice('k6');
    await settled(1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain('7 of 10');
    // the hourly marker of lib/alerts.ts runs out, the day's own does not
    await getRedis().del(...(await getRedis().keys('alert:*')));
    resetLocalAlertMarkers();
    for (let i = 7; i < 10; i++) await invoice(`k${i}`);
    await outcome(invoice('k10'));
    await outcome(invoice('k11'));
    await settled(2);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain('sold out');
  });
  test('an organisation that has paid before is held to its own share, not its network', async () => {
    const { issueClient } = await import('./issue-client');
    daily = { ...daily, limit: 8, netPct: 10, paidReservePct: 50 };
    await getRedis().set(orgPaidKey('org_paid'), '1');
    const ip = '203.0.113.9';
    const paid = await issueClient({ buyer: wallet(5), ip, orgId: 'org_paid' });
    const fresh = await issueClient({ buyer: wallet(6), ip, orgId: 'org_new' });
    expect(await outcome(invoice('n1', fresh))).toBe('ok');
    expect(await outcome(invoice('n2', fresh))).toBe('not_sent DAILY_CARD_SHARE');
    for (const k of ['p1', 'p2', 'p3', 'p4']) expect(await outcome(invoice(k, paid))).toBe('ok');
    expect(await outcome(invoice('p5', paid))).toBe('not_sent DAILY_CARD_SHARE');
  });
});

describe('a slot', () => {
  test('comes back when the request never left this server', async () => {
    daily = { ...daily, limit: 1 };
    await getRedis().set('provider:cooldown', '1');
    expect(await outcome(invoice('a'))).toBe('not_sent rate');
    await getRedis().del('provider:cooldown');
    expect(issued).toHaveLength(0);
    expect(await outcome(invoice('b'))).toBe('ok');
  });
  test('stays when the request may have reached izipay, also when a later try of the same order is not sent', async () => {
    daily = { ...daily, limit: 1 };
    answer = 'lost';
    expect(await outcome(invoice('a'))).toBe('unknown unavailable');
    await getRedis().set('provider:cooldown', '1');
    expect(await outcome(invoice('a'))).toBe('not_sent rate');
    await getRedis().del('provider:cooldown');
    answer = 'ok';
    expect(await outcome(invoice('b'))).toBe('not_sent DAILY_CARD_LIMIT');
    // the same order still answers after the day is full
    expect(await outcome(invoice('a'))).toBe('ok');
  });
  test('parallel orders never pass the limit', async () => {
    daily = { ...daily, limit: 5 };
    const r = await Promise.all(Array.from({ length: 20 }, (_, i) => outcome(invoice(`c${i}`))));
    expect(r.filter((x) => x === 'ok')).toHaveLength(5);
  });
  test('a batch takes all its slots or none, and gives back the ones it never sent', async () => {
    daily = { ...daily, limit: 3 };
    const hold = izipayProvider.holdIssues as NonNullable<typeof izipayProvider.holdIssues>;
    expect(await outcome(hold(['r1', 'r2', 'r3', 'r4'], undefined))).toBe('not_sent DAILY_CARD_LIMIT');
    const release = await hold(['r1', 'r2', 'r3'], undefined);
    expect(await outcome(invoice('x1'))).toBe('not_sent DAILY_CARD_LIMIT');
    expect(await outcome(invoice('r1'))).toBe('ok');
    await release();
    await release();
    expect(await outcome(invoice('x1'))).toBe('ok');
    expect(await outcome(invoice('x2'))).toBe('ok');
    expect(await outcome(invoice('x3'))).toBe('not_sent DAILY_CARD_LIMIT');
  });
});

// Review r1b area A regressions: the PoCs for r1b-ops-04, r1b-ops-05 (= r1b-access-02), r1b-ops-06 (quote side) and
// r1b-ops-14, ported to the real routes. Each test asserts the SAFE behaviour, so every one FAILED on 8921918 and
// passes once quotes reserve atomically and every order route is rate limited.
// New settings are read through namespace imports so this file also loads on the old tree.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { config } from '../../config';
import { closeDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import * as ratelimit from '../../lib/ratelimit';
import { closeRedis, getRedis } from '../../lib/redis';
import { ORDER_CREATING_ROUTES } from '../../lib/windDown';
import { closeOrdersQueue } from '../orders/worker';
import * as velocity from './velocity';
import {
  batchPay,
  call,
  installStubs,
  newOrg,
  quote,
  removeStubs,
  resetState,
  upstream,
  wallet,
} from './velocity.testkit';

// biome-ignore lint/suspicious/noExplicitAny: settings that only exist after the fix
const rl = (ratelimit as any).rateLimitSettings as Record<string, unknown> | undefined;
// biome-ignore lint/suspicious/noExplicitAny: settings that only exist after the fix
const vs = (velocity as any).velocitySettings as Record<string, unknown> | undefined;
// biome-ignore lint/suspicious/noExplicitAny: config keys that only exist after the fix
const cfg = config as any;
const WALLET_CARDS = config.VELOCITY_CARDS_PER_DAY;
const IP_CARDS: number = cfg.VELOCITY_CARDS_PER_IP_DAY ?? config.VELOCITY_CARDS_PER_DAY;
const saved = rl ? { ...rl } : {};
/** Lifts the request rate limit so a test measures the velocity windows alone. */
const liftRequestLimits = () => {
  if (rl) {
    rl.orderRoutesPerIpMin = () => 100_000;
    rl.orderRoutesPerOrgMin = () => 100_000;
  }
};
const v4 = (i: number) => `198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`;

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  installStubs();
  await resetState();
});
afterEach(() => {
  removeStubs();
  if (rl) Object.assign(rl, saved);
  if (vs) vs.failOpen = false;
});
afterAll(async () => {
  await closeOrdersQueue();
  await closeRedis();
  await closeDb();
});

describe('r1b-ops-05 / r1b-access-02: check-then-record race and IPv6', () => {
  test('30 parallel quotes from one wallet build at most the wallet limit, and refused ones never reach upstream', async () => {
    upstream.relayDelayMs = 50; // the Provider and Relay round trips between the old check and record
    const res = await Promise.all(
      Array.from({ length: WALLET_CARDS * 3 }, (_, i) =>
        quote({ buyer: wallet(0), email: `r${i}@ex.com`, ip: v4(i) }),
      ),
    );
    const built = res.filter((r) => r.status === 201).length;
    console.log(
      `[ops-05] limit=${WALLET_CARDS} parallel=${res.length} built=${built} providerQuotes=${upstream.providerQuotes} 429s=${res.filter((r) => r.status === 429).length}`,
    );
    expect(built).toBeLessThanOrEqual(WALLET_CARDS); // 8921918: 30
    expect(upstream.providerQuotes).toBeLessThanOrEqual(WALLET_CARDS);
  });

  test('25 parallel quotes from one IPv4 address (fresh wallets and emails) build at most the network limit', async () => {
    liftRequestLimits();
    upstream.relayDelayMs = 50;
    const res = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        quote({ buyer: wallet(i), email: `s${i}@ex.com`, ip: '203.0.113.9' }),
      ),
    );
    const built = res.filter((r) => r.status === 201).length;
    console.log(`[access-02 skeptic] 25 parallel from one IPv4: built=${built} (network limit ${IP_CARDS})`);
    expect(built).toBeLessThanOrEqual(Math.min(IP_CARDS, 24)); // 8921918: 25 of 25
  });

  test('every address in one IPv6 /64 is one network', async () => {
    liftRequestLimits();
    let built = 0;
    for (let i = 0; i < IP_CARDS + 10; i++)
      if (
        (
          await quote({
            buyer: wallet(i),
            email: `v${i}@ex.com`,
            ip: `2001:db8:4663:1::${(i + 1).toString(16)}`,
          })
        ).status === 201
      )
        built++;
    console.log(
      `[ops-05] ${IP_CARDS + 10} quotes from 2001:db8:4663:1::/64: built=${built} (network limit ${IP_CARDS})`,
    );
    expect(built).toBeLessThanOrEqual(IP_CARDS); // 8921918: 30 (each address its own bucket)
  });

  test('quotes that fail after the invoice still count, so failures cannot be repeated without limit', async () => {
    liftRequestLimits();
    upstream.failRelay = () => true;
    for (let i = 0; i < WALLET_CARDS + 5; i++)
      await quote({ buyer: wallet(0), email: `f${i}@ex.com`, ip: v4(i) });
    console.log(
      `[access-02] ${WALLET_CARDS + 5} failing quotes from one wallet: invoices=${upstream.invoices}`,
    );
    expect(upstream.invoices).toBeLessThanOrEqual(WALLET_CARDS); // 8921918: 15
  });

  test('a burst of quote requests from one client is cut off with 429 and Retry-After', async () => {
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 60; i++) {
      const r = await call('POST', '/v1/checkout/quote', { ip: '203.0.113.7', body: { buyer: 'nope' } });
      statuses.push(r.status);
      if (r.status === 429) retryAfter ??= r.headers.get('retry-after');
    }
    const limited = statuses.filter((s) => s === 429).length;
    console.log(
      `[access-02 poc02] 60 quote POSTs from one IP: ${limited} answered 429, retry-after=${retryAfter}`,
    );
    expect(limited).toBeGreaterThan(0); // 8921918: 0
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });

  test('every order-creating route is rate limited per network, before auth or validation', async () => {
    const open: string[] = [];
    for (const route of ORDER_CREATING_ROUTES) {
      const path = route.replace(':id', `org_${'a'.repeat(32)}`).replace(':batchId', `bat_${'b'.repeat(32)}`);
      let last = 0;
      for (let i = 0; i < 40; i++) last = (await call('POST', path, { ip: '203.0.113.50', body: {} })).status;
      if (last !== 429) open.push(`${route}=${last}`);
      await resetState();
    }
    console.log(`[access-02] order routes without a per-network limit: ${open.join(' ') || 'none'}`);
    expect(open).toEqual([]);
  });

  test('the org-session quote route has a per-org limit', async () => {
    const o = await newOrg();
    let limited = 0;
    for (let i = 0; i < 60; i++)
      if (
        (await call('POST', `/v1/orgs/${o.orgId}/checkout/quote`, { token: o.token, ip: v4(i), body: {} }))
          .status === 429
      )
        limited++;
    console.log(`[access-02] 60 org quote POSTs from 60 addresses: ${limited} answered 429`);
    expect(limited).toBeGreaterThan(0); // 8921918: 0
  });
});

describe('r1b-ops-14: the network limit is its own setting', () => {
  test('a second wallet behind the same address can still order after the first wallet is at its limit', async () => {
    liftRequestLimits();
    for (let i = 0; i < WALLET_CARDS; i++)
      expect((await quote({ buyer: wallet(0), email: `a${i}@ex.com`, ip: '203.0.113.20' })).status).toBe(201);
    const second = await quote({ buyer: wallet(1), email: 'b@ex.com', ip: '203.0.113.20' });
    console.log(
      `[ops-14] wallet limit ${WALLET_CARDS}, network limit ${IP_CARDS}: second wallet -> ${second.status}`,
    );
    expect(second.status).toBe(201); // 8921918: 429 (the network reused the wallet limit)
  });
});

describe('r1b-ops-06: top-up quotes', () => {
  test('one client cannot make unlimited top-up quotes', async () => {
    upstream.failRelay = () => true;
    const statuses: number[] = [];
    for (let i = 0; i < 120; i++)
      statuses.push(
        (
          await call('POST', '/v1/topup/quote', {
            ip: '198.51.100.7',
            body: { buyer: wallet(i), originChainId: 8453, amountUsd: '10' },
          })
        ).status,
      );
    console.log(
      `[ops-06] 120 top-up quotes from one client: ${statuses.filter((s) => s === 429).length} refused with 429, ${upstream.relayQuotes} Relay calls`,
    );
    expect(statuses).toContain(429); // 8921918: no 429, 120 Relay calls
    expect(upstream.relayQuotes).toBeLessThanOrEqual(config.QUOTE_RATE_PER_IP_MIN ?? 10);
  });

  test('one buyer cannot spread unlimited top-up quotes over many addresses', async () => {
    upstream.failRelay = () => true;
    const perBuyer: number = cfg.TOPUP_QUOTES_PER_BUYER_DAY ?? 20;
    for (let i = 0; i < perBuyer + 20; i++)
      await call('POST', '/v1/topup/quote', {
        ip: v4(i),
        body: { buyer: wallet(0), originChainId: 8453, amountUsd: '10' },
      });
    console.log(
      `[ops-06] ${perBuyer + 20} top-up quotes for one buyer from as many addresses: ${upstream.relayQuotes} Relay calls`,
    );
    expect(upstream.relayQuotes).toBeLessThanOrEqual(perBuyer); // 8921918: 40
  });
});

describe('r1b-ops-04: batches', () => {
  test('one wallet cannot pass the daily card and USD limits through a self-serve org batch', async () => {
    const o = await newOrg();
    const n = WALLET_CARDS + 4; // 14 cards of 190 USD = 2,660 USD
    const pay = await batchPay(o, {
      buyer: wallet(0),
      emails: Array.from({ length: n }, (_, i) => `r${i}@ex.com`),
      usd: '190',
      ip: '203.0.113.30',
    });
    console.log(
      `[ops-04] batch of ${n} cards / ${n * 190} USD from one wallet: pay ${pay.status}; invoices=${upstream.invoices}`,
    );
    expect(pay.status).toBe(429); // 8921918: 200
    expect(upstream.invoices).toBe(0);
  });

  test('batch rows count in the buyer wallet window', async () => {
    liftRequestLimits();
    const o = await newOrg();
    const rows = 4;
    const pay = await batchPay(o, {
      buyer: wallet(0),
      emails: Array.from({ length: rows }, (_, i) => `b${i}@ex.com`),
      ip: '203.0.113.31',
    });
    expect(pay.status).toBe(200);
    let built = 0;
    for (let i = 0; i < WALLET_CARDS; i++)
      if ((await quote({ buyer: wallet(0), email: `s${i}@ex.com`, ip: v4(i) })).status === 201) built++;
    console.log(`[ops-04] after a ${rows}-row batch, single quotes built for the same wallet: ${built}`);
    expect(built).toBeLessThanOrEqual(WALLET_CARDS - rows); // 8921918: 10
  });
});

describe('fail closed', () => {
  test('a velocity store failure refuses the quote with a plain 503 before any upstream call', async () => {
    const redis = getRedis();
    const realEval = redis.eval.bind(redis);
    // biome-ignore lint/suspicious/noExplicitAny: inject a Redis failure on the reservation script only
    (redis as any).eval = async () => {
      throw new Error('connection lost (test)');
    };
    try {
      const r = await quote({ buyer: wallet(0), email: 'x@ex.com', ip: '203.0.113.40' });
      console.log(
        `[area A] Redis down at reservation: ${r.status} ${r.body.error?.message}; providerQuotes=${upstream.providerQuotes}`,
      );
      expect(r.status).toBe(503); // 8921918: 201 (velocity never used a script)
      expect(r.body.error.message).toBe('The service is busy. Please try again shortly.');
      expect(upstream.providerQuotes).toBe(0);
      if (vs) {
        vs.failOpen = true; // honoured only under NODE_ENV=test
        expect((await quote({ buyer: wallet(0), email: 'y@ex.com', ip: '203.0.113.41' })).status).toBe(201);
      }
    } finally {
      // biome-ignore lint/suspicious/noExplicitAny: restore
      (redis as any).eval = realEval;
    }
  });
});

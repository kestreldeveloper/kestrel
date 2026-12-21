// Property (review r1b area A): under any number of concurrent requests across ALL order-creating routes (public
// quote, org quote, top-up quote, batch upload and pay), the cards and USD per wallet, per email, per network (IPv4
// address or IPv6 /64) and per org in any 24 h never exceed their limits, and no request reaches a Provider or Relay
// call without first holding a reservation.
//
// Each run fires one burst: Promise.all of 20 to 60 requests over a small pool of wallets, emails (with case and
// +tag variants), addresses (several inside one IPv6 /64, and an IPv4-mapped one) and two orgs, with batches of
// random sizes and Provider and Relay failures at random. After each burst it checks (1) what was BUILT per key, from
// the responses, against the limits, (2) what the windows hold (committed plus live reservations) against the
// limits, and (3) Provider quotes, invoices and Relay quotes against the reservations granted in that burst.
// Windows are emptied every 5 bursts, so the limits are reached again and again.
// Seeds: PROPERTY_SEED=<n> replays one; VELOCITY_PROPERTY_BURSTS sets the runs per seed (300 by default).
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { config } from '../../config';
import { closeDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { ipBucket, rateLimitSettings } from '../../lib/ratelimit';
import { closeRedis } from '../../lib/redis';
import { closeOrdersQueue } from '../orders/worker';
import {
  emailWindowId,
  ipWindowId,
  velocityEmail,
  velocityKey,
  velocitySettings,
  windowUsage,
} from './velocity';
import {
  batchPay,
  call,
  clearKeys,
  installStubs,
  newOrg,
  orgQuote,
  quote,
  type Res,
  removeStubs,
  resetState,
  upstream,
  wallet,
} from './velocity.testkit';

const SEEDS = process.env.PROPERTY_SEED ? [Number(process.env.PROPERTY_SEED)] : [20261221, 4663, 9001];
const BURSTS = Number(process.env.VELOCITY_PROPERTY_BURSTS ?? 300);
const M = 1_000_000n;
const LIMITS = {
  wallet: { cards: 6, usd: 600n * M },
  ip: { cards: 9, usd: 900n * M },
  email: { cards: 2, usd: 300n * M },
  org: { cards: 8, usd: 800n * M },
  topupBuyer: 4,
  topupIp: 6,
};
const WALLETS = 4;
const EMAILS = 6;
/** Batch rows draw from these and from ten more addresses (an upload refuses rows already at the email limit). */
const BATCH_EMAILS = 16;
/** Two IPv4 addresses (one also as IPv4-mapped IPv6), three addresses in one /64, one in another /64. */
const IPS = [
  '203.0.113.1',
  '::ffff:203.0.113.1',
  '198.51.100.9',
  '2001:db8:aa:1::1',
  '2001:db8:aa:1::2',
  '2001:db8:aa:1:ffff:ffff:ffff:3',
  '2001:db8:aa:2::1',
];
const emailOf = (e: number, variant: number) =>
  variant === 0 ? `u${e}@ex.com` : variant === 1 ? `U${e}@EX.com` : `u${e}+t${variant}@ex.com`;

type Req =
  | { kind: 'quote'; w: number; e: number; v: number; ip: number; usd: number }
  | { kind: 'org'; org: number; w: number; e: number; v: number; ip: number; usd: number }
  | { kind: 'topup'; w: number; ip: number; usd: number }
  | { kind: 'batch'; org: number; w: number; ip: number; rows: { e: number; v: number; usd: number }[] };

const card = { e: fc.nat(EMAILS - 1), v: fc.nat(3), usd: fc.integer({ min: 10, max: 200 }) };
const reqArb: fc.Arbitrary<Req> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('quote' as const),
      w: fc.nat(WALLETS - 1),
      ip: fc.nat(IPS.length - 1),
      ...card,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('org' as const),
      org: fc.nat(1),
      w: fc.nat(WALLETS - 1),
      ip: fc.nat(IPS.length - 1),
      ...card,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('topup' as const),
      w: fc.nat(WALLETS - 1),
      ip: fc.nat(IPS.length - 1),
      usd: fc.integer({ min: 5, max: 500 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('batch' as const),
      org: fc.nat(1),
      w: fc.nat(WALLETS - 1),
      ip: fc.nat(IPS.length - 1),
      rows: fc.array(fc.record({ ...card, e: fc.nat(BATCH_EMAILS - 1) }), { minLength: 1, maxLength: 7 }),
    }),
  },
);
const burstArb = fc.record({
  reqs: fc.array(reqArb, { minLength: 20, maxLength: 60 }),
  failRate: fc.constantFrom(0, 0, 0.1, 0.3),
  failSeed: fc.integer({ min: 1, max: 2 ** 30 }),
});

/** A tiny seeded generator for the failure switches (the burst's own seed, so a replay fails the same calls). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
}

type Use = { n: number; usd: bigint };
const stats = {
  seed: 0,
  bursts: 0,
  requests: 0,
  builtCards: 0,
  builtOrders: 0,
  batchesPaid: 0,
  topups: 0,
  granted: 0,
  status: {} as Record<number, number>,
  providerQuotes: 0,
  invoices: 0,
  relayQuotes: 0,
  maxUse: {} as Record<string, number>,
  ms: 0,
};

const saved = {
  limits: velocitySettings.limits,
  onGrant: velocitySettings.onGrant,
  rl: { ...rateLimitSettings },
};
beforeAll(async () => {
  await runMigrations(config.DATABASE_URL);
  installStubs();
});
afterEach(() => {
  velocitySettings.limits = saved.limits;
  velocitySettings.onGrant = saved.onGrant;
  Object.assign(rateLimitSettings, saved.rl);
});
afterAll(async () => {
  removeStubs();
  await closeOrdersQueue();
  await closeRedis();
  await closeDb();
});

describe('velocity reservations under concurrent bursts', () => {
  for (const seed of SEEDS)
    test(`seed ${seed}: ${BURSTS} bursts of 20-60 concurrent requests`, async () => {
      const t0 = Date.now();
      await resetState();
      velocitySettings.limits = () => ({ ...LIMITS });
      // the request rate limit is a separate layer (velocity.regression.test.ts); lifted so the windows bind
      rateLimitSettings.orderRoutesPerIpMin = () => 1_000_000;
      rateLimitSettings.orderRoutesPerOrgMin = () => 1_000_000;
      const orgs = [await newOrg('A'), await newOrg('B')];
      Object.assign(stats, {
        seed,
        bursts: 0,
        requests: 0,
        builtCards: 0,
        builtOrders: 0,
        batchesPaid: 0,
        topups: 0,
        granted: 0,
        status: {},
        providerQuotes: 0,
        invoices: 0,
        relayQuotes: 0,
        maxUse: {},
      });
      let built = new Map<string, Use>();
      let batchNo = 0;
      const add = (k: string, usd: bigint) => {
        const u = built.get(k) ?? { n: 0, usd: 0n };
        built.set(k, { n: u.n + 1, usd: u.usd + usd });
      };
      const cardKeys = (w: number, email: string, ip: string, org: number | null) => [
        `w:${w}`,
        `e:${velocityEmail(email)}`,
        `i:${ipBucket(ip)}`,
        ...(org === null ? [] : [`o:${org}`]),
      ];

      await fc.assert(
        fc.asyncProperty(burstArb, async (burst) => {
          if (stats.bursts % 5 === 0) {
            await clearKeys('fraud:vel:*', 'orgs:*');
            built = new Map();
          }
          stats.bursts++;
          upstream.reset();
          const r = rng(burst.failSeed);
          upstream.failQuote = () => r() < burst.failRate / 3;
          upstream.failInvoice = () => r() < burst.failRate / 3;
          upstream.failRelay = () => r() < burst.failRate;
          upstream.relayDelayMs = 2;
          let grantedCards = 0;
          let grantedTopups = 0;
          velocitySettings.onGrant = (units, kind) => {
            if (kind === 'cards') grantedCards += units;
            else grantedTopups += units;
          };
          const results = await Promise.all(
            burst.reqs.map(async (q): Promise<[Req, Res]> => {
              switch (q.kind) {
                case 'quote':
                  return [
                    q,
                    await quote({
                      buyer: wallet(q.w),
                      email: emailOf(q.e, q.v),
                      usd: String(q.usd),
                      ip: IPS[q.ip],
                    }),
                  ];
                case 'org':
                  return [
                    q,
                    await orgQuote(orgs[q.org] as { orgId: string; token: string }, {
                      buyer: wallet(q.w),
                      email: emailOf(q.e, q.v),
                      usd: String(q.usd),
                      ip: IPS[q.ip],
                    }),
                  ];
                case 'topup':
                  return [
                    q,
                    await call('POST', '/v1/topup/quote', {
                      ip: IPS[q.ip],
                      body: { buyer: wallet(q.w), originChainId: 8453, amountUsd: String(q.usd) },
                    }),
                  ];
                case 'batch': {
                  const no = ++batchNo;
                  // a memo per batch keeps every upload distinct (the same rows twice are one batch)
                  const res = await batchPay(orgs[q.org] as { orgId: string; token: string }, {
                    buyer: wallet(q.w),
                    emails: q.rows.map((x) => emailOf(x.e, x.v)),
                    usds: q.rows.map((x) => String(x.usd)),
                    memo: `m${seed}-${no}`,
                    ip: IPS[q.ip],
                  });
                  return [q, res];
                }
              }
            }),
          );
          for (const [q, res] of results) {
            stats.requests++;
            stats.status[res.status] = (stats.status[res.status] ?? 0) + 1;
            expect(res.status).not.toBe(500);
            const ip = IPS[q.ip] as string;
            if (q.kind === 'quote' || q.kind === 'org') {
              if (res.status !== 201) continue;
              stats.builtCards++;
              stats.builtOrders++;
              for (const k of cardKeys(q.w, emailOf(q.e, q.v), ip, q.kind === 'org' ? q.org : null))
                add(k, BigInt(q.usd) * M);
            } else if (q.kind === 'batch') {
              if (res.status !== 200) continue;
              stats.batchesPaid++;
              for (const row of q.rows) {
                stats.builtCards++;
                for (const k of cardKeys(q.w, emailOf(row.e, row.v), ip, q.org)) add(k, BigInt(row.usd) * M);
              }
            } else if (res.status === 201) stats.topups++;
          }
          // (1) what was built per key, from the answers
          for (const [k, u] of built) {
            const lim = LIMITS[({ w: 'wallet', e: 'email', i: 'ip', o: 'org' } as const)[k[0] as 'w']];
            stats.maxUse[k[0] as string] = Math.max(stats.maxUse[k[0] as string] ?? 0, u.n / lim.cards);
            if (u.n > lim.cards || u.usd > lim.usd)
              throw new Error(
                `built over the limit on ${k}: ${u.n} cards, ${u.usd} micros (limit ${lim.cards}, ${lim.usd})`,
              );
          }
          // (2) what the windows hold: committed plus live reservations
          const windows: (readonly [string, { readonly cards: number; readonly usd: bigint | null }])[] = [
            ...Array.from(
              { length: WALLETS },
              (_, w) => [velocityKey('w', wallet(w)), LIMITS.wallet] as const,
            ),
            ...Array.from(
              { length: BATCH_EMAILS },
              (_, e) => [velocityKey('e', emailWindowId(emailOf(e, 0))), LIMITS.email] as const,
            ),
            ...IPS.map((ip) => [velocityKey('i', ipWindowId(ip)), LIMITS.ip] as const),
            ...orgs.map((o) => [velocityKey('o', o.orgId), LIMITS.org] as const),
            ...Array.from(
              { length: WALLETS },
              (_, w) => [velocityKey('tw', wallet(w)), { cards: LIMITS.topupBuyer, usd: null }] as const,
            ),
            ...IPS.map(
              (ip) => [velocityKey('ti', ipWindowId(ip)), { cards: LIMITS.topupIp, usd: null }] as const,
            ),
          ];
          for (const [key, lim] of windows) {
            const u = await windowUsage(key);
            if (u.n > lim.cards || (lim.usd !== null && u.usd > lim.usd))
              throw new Error(`window ${key} holds ${u.n} / ${u.usd} (limit ${lim.cards} / ${lim.usd})`);
          }
          // (3) no upstream call without a reservation
          stats.granted += grantedCards + grantedTopups;
          stats.providerQuotes += upstream.providerQuotes;
          stats.invoices += upstream.invoices;
          stats.relayQuotes += upstream.relayQuotes;
          if (upstream.providerQuotes > grantedCards || upstream.invoices > grantedCards)
            throw new Error(
              `Provider calls ${upstream.providerQuotes}/${upstream.invoices} > granted cards ${grantedCards}`,
            );
          if (upstream.relayQuotes > grantedCards + grantedTopups)
            throw new Error(`Relay quotes ${upstream.relayQuotes} > granted ${grantedCards + grantedTopups}`);
        }),
        { seed, numRuns: BURSTS, endOnFailure: true, verbose: 1 },
      );
      stats.ms = Date.now() - t0;
      const maxUse = Object.fromEntries(
        Object.entries(stats.maxUse).map(([k, v]) => [k, Math.round(v * 100) / 100]),
      );
      console.log(`velocity property: ${JSON.stringify({ ...stats, maxUse })}`);
      expect(stats.bursts).toBe(BURSTS);
    }, 900_000);
});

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
//
// Review r2 (r2-money-01): the wallet window caps what a wallet PAYS. Unpaid quotes hold it only until their invoice
// expires, and an org's routes see only their own holds. So each burst also has STRANGERS quoting on the public route
// for the four wallets from addresses and emails of their own, and after each burst some built orders are paid,
// sent by the buyer or by another address (a bundler or relayer). Checked per burst: (4) paid cards per wallet (counted
// on the order's BUYER, whoever sent the transaction: review r3-money-01) never pass the limit, (5) the holds of each source (public, each org) never pass it, (6) property (a): with only
// its own paid cards counting against it, every wallet with room left gets a public quote 31 minutes later (every
// invoice expired) and an org quote at once, whatever strangers did; and (7) the unpaid-order windows and the /48
// windows stay under their caps. A last test drives Provider permits with junk expiry reads and public quotes at
// random and checks that a paid order's fulfilment permits are always there (r2-money-02) and that public quotes never
// take the expiry lane's floor (r3-money-03).
//
// Review r3 (r3-money-01/02): "only a proven buyer's own payments touch its wallet window, and every global cap is
// rationed per client". A third test drives reserveCards directly with a moving clock: legit public clients and two
// orgs with paid history, attackers from many IPv4 networks, many IPv6 /64s in two /48s and many throwaway orgs, and
// smart-wallet buyers whose payments all arrive in transactions sent by one bundler. Checked per burst: no client's
// share window ever holds more than its share, no global cap or the new-org pool holds more than its size, a legit
// client is never shed (503) while the attackers fill everything they can, paid cards per buyer never pass the wallet
// limit, and the bundler's own wallet window stays empty.
// Seeds: PROPERTY_SEED=<n> replays one; VELOCITY_PROPERTY_BURSTS sets the runs per seed (300 by default).
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { config } from '../../config';
import { closeDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { AppError } from '../../lib/errors';
import { ipBucket, rateLimitSettings } from '../../lib/ratelimit';
import { closeRedis, getRedis } from '../../lib/redis';
import { type Lane, laneWindows, takePermit } from '../../lib/upstream';
import { closeOrdersQueue } from '../orders/worker';
import { httpSettings, providerBudget } from '../provider/http';
import {
  CapacityShed,
  countPaidCard,
  emailWindowId,
  ip48WindowId,
  ipWindowId,
  orgPaidKey,
  reserveCards,
  shareOf,
  unpaidKey,
  VelocityRefused,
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
  ip48Multiplier: 8,
  // low enough to bind inside a 5-burst epoch (r2-money-02)
  unpaidPerHour: 20,
  unpaidPerHourOrg: 15,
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
/** Strangers quote from addresses of their own: four IPv4 and two IPv6 networks in other /48s. */
const STRANGER_IPS = [
  '192.0.2.10',
  '192.0.2.11',
  '198.51.100.77',
  '203.0.113.200',
  '2001:db8:bb:1::1',
  '2001:db8:cc:1::1',
];
const emailOf = (e: number, variant: number) =>
  variant === 0 ? `u${e}@ex.com` : variant === 1 ? `U${e}@EX.com` : `u${e}+t${variant}@ex.com`;

type Req =
  | { kind: 'quote'; w: number; e: number; v: number; ip: number; usd: number }
  | { kind: 'stranger'; w: number; e: number; ip: number; usd: number }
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
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('stranger' as const),
      w: fc.nat(WALLETS - 1),
      e: fc.nat(999),
      ip: fc.nat(STRANGER_IPS.length - 1),
      usd: fc.integer({ min: 10, max: 500 }),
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
  /** Per built order: paid or not, and from which wallet (the buyer's, or another one: a proxy payer). */
  pays: fc.array(fc.record({ pay: fc.boolean(), from: fc.nat(WALLETS + 1) }), {
    minLength: 60,
    maxLength: 60,
  }),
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
  strangerBuilt: 0,
  paid: 0,
  paidViaOtherSender: 0,
  overLimitAtPayment: 0,
  probes: 0,
  probesBuyable: 0,
  probesRefusedWithRoom: 0,
  shed503: 0,
  maxPaid: 0,
  ms: 0,
};

const saved = {
  limits: velocitySettings.limits,
  onGrant: velocitySettings.onGrant,
  now: velocitySettings.now,
  rl: { ...rateLimitSettings },
};
beforeAll(async () => {
  await runMigrations(config.DATABASE_URL);
  installStubs();
});
afterEach(() => {
  velocitySettings.limits = saved.limits;
  velocitySettings.onGrant = saved.onGrant;
  velocitySettings.now = saved.now;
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
        strangerBuilt: 0,
        paid: 0,
        paidViaOtherSender: 0,
        overLimitAtPayment: 0,
        probes: 0,
        probesBuyable: 0,
        probesRefusedWithRoom: 0,
        shed503: 0,
        maxPaid: 0,
      });
      // real time; the public probes of property (a) run 31 minutes ahead (every invoice so far has expired by then)
      let clock = Date.now();
      velocitySettings.now = () => clock;
      let probeNo = 0;
      /** Paid cards per buyer wallet in this epoch (the model of property (b)). */
      let paidBy = new Map<number, Use>();
      /** Paid cards per recipient email in this epoch (audit LIM-01: the email window caps paid cards). */
      let paidTo = new Map<string, Use>();
      let built = new Map<string, Use>();
      let batchNo = 0;
      const add = (k: string, usd: bigint) => {
        const u = built.get(k) ?? { n: 0, usd: 0n };
        built.set(k, { n: u.n + 1, usd: u.usd + usd });
      };
      // the wallet and (audit LIM-01) email windows count paid cards and live holds, not built ones (r2-money-01):
      // checked in (4) and (5)
      const cardKeys = (_w: number, _email: string, ip: string, org: number | null) => [
        `i:${ipBucket(ip)}`,
        ...(org === null ? [] : [`o:${org}`]),
      ];

      await fc.assert(
        fc.asyncProperty(burstArb, async (burst) => {
          if (stats.bursts % 5 === 0) {
            await clearKeys('fraud:vel:*', 'orgs:*');
            built = new Map();
            paidBy = new Map();
            paidTo = new Map();
          }
          stats.bursts++;
          clock = Date.now();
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
                case 'stranger':
                  return [
                    q,
                    await quote({
                      buyer: wallet(q.w),
                      email: `s${q.e}@junk.example`,
                      usd: String(q.usd),
                      ip: STRANGER_IPS[q.ip],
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
            if (res.status === 503) stats.shed503++;
            if (q.kind === 'stranger') {
              if (res.status === 201) stats.strangerBuilt++;
              continue;
            }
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
            ...IPS.map((ip) => [velocityKey('i', ipWindowId(ip)), LIMITS.ip] as const),
            ...orgs.map((o) => [velocityKey('o', o.orgId), LIMITS.org] as const),
            ...Array.from(
              { length: WALLETS },
              (_, w) => [velocityKey('tw', wallet(w)), { cards: LIMITS.topupBuyer, usd: null }] as const,
            ),
            ...IPS.map(
              (ip) => [velocityKey('ti', ipWindowId(ip)), { cards: LIMITS.topupIp, usd: null }] as const,
            ),
            // (7) the /48 tier and the unpaid-order caps
            ...[...new Set([...IPS, ...STRANGER_IPS].map(ip48WindowId).filter((x) => x !== null))].map(
              (id) =>
                [
                  velocityKey('i48', id as string),
                  { cards: LIMITS.ip.cards * LIMITS.ip48Multiplier, usd: LIMITS.ip.usd * 8n },
                ] as const,
            ),
          ];
          for (const [key, lim] of [
            [unpaidKey('pub'), LIMITS.unpaidPerHour],
            [unpaidKey('org'), LIMITS.unpaidPerHourOrg],
          ] as const) {
            const u = await windowUsage(key, clock, { windowMs: 3_600_000 });
            if (u.n > lim) throw new Error(`unpaid window ${key} holds ${u.n} (cap ${lim})`);
          }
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
          // (4) payments: some built orders are paid, in a transaction sent by the buyer or by another address (a
          // bundler or relayer); each counts on the order's buyer, never on the sender (r3-money-01)
          let i = 0;
          for (const [q, res] of results) {
            if ((q.kind !== 'quote' && q.kind !== 'org' && q.kind !== 'stranger') || res.status !== 201)
              continue;
            const choice = burst.pays[i++ % burst.pays.length] as { pay: boolean; from: number };
            if (!choice.pay) continue;
            const micros = BigInt(q.usd) * M;
            const to = velocityEmail(q.kind === 'stranger' ? `s${q.e}@junk.example` : emailOf(q.e, q.v));
            const r = await countPaidCard({
              orderId: res.body.orderId as string,
              buyer: wallet(q.w),
              micros,
              orgId: q.kind === 'org' ? (orgs[q.org] as { orgId: string }).orgId : null,
            });
            const u = paidBy.get(q.w) ?? { n: 0, usd: 0n };
            const ue = paidTo.get(to) ?? { n: 0, usd: 0n };
            const fits =
              u.n + 1 <= LIMITS.wallet.cards &&
              u.usd + micros <= LIMITS.wallet.usd &&
              ue.n + 1 <= LIMITS.email.cards &&
              ue.usd + micros <= LIMITS.email.usd;
            if ((r === 'counted') !== fits)
              throw new Error(
                `payment answer ${r} for wallet ${q.w} at ${u.n} paid / ${u.usd} (model: ${fits})`,
              );
            if (r === 'counted') {
              paidBy.set(q.w, { n: u.n + 1, usd: u.usd + micros });
              paidTo.set(to, { n: ue.n + 1, usd: ue.usd + micros });
              stats.paid++;
              if (choice.from < WALLETS && choice.from !== q.w) stats.paidViaOtherSender++;
            } else stats.overLimitAtPayment++;
          }
          for (let w = 0; w < WALLETS; w++) {
            const key = velocityKey('w', wallet(w));
            const paidNow = await windowUsage(key, clock, { committedOnly: true });
            const model = paidBy.get(w) ?? { n: 0, usd: 0n };
            stats.maxPaid = Math.max(stats.maxPaid, paidNow.n / LIMITS.wallet.cards);
            if (paidNow.n > LIMITS.wallet.cards || paidNow.usd > LIMITS.wallet.usd)
              throw new Error(`wallet ${w} paid ${paidNow.n} / ${paidNow.usd} (limit 6 / 600 USD)`);
            if (paidNow.n !== model.n || paidNow.usd !== model.usd)
              throw new Error(
                `wallet ${w} committed ${paidNow.n} / ${paidNow.usd}, model ${model.n} / ${model.usd}`,
              );
            // (5) the holds of each source alone never pass the limit (each reservation saw at least those)
            for (const src of ['pub', ...orgs.map((o) => `o.${o.orgId}`)]) {
              const seen = await windowUsage(key, clock, { scope: src });
              const holds = { n: seen.n - paidNow.n, usd: seen.usd - paidNow.usd };
              if (
                src !== 'pub' &&
                (seen.n > LIMITS.wallet.cards || seen.usd > LIMITS.wallet.usd) &&
                model.n === 0
              )
                throw new Error(`wallet ${w}: ${src} sees ${seen.n} / ${seen.usd} with nothing paid`);
              if (holds.n > LIMITS.wallet.cards || holds.usd > LIMITS.wallet.usd)
                throw new Error(`wallet ${w}: ${src} holds ${holds.n} / ${holds.usd} (limit 6 / 600 USD)`);
            }
          }
          // (4e, 5e) audit LIM-01: paid cards per email never pass the limit and match the model; each source's
          // holds on an email alone never pass it
          for (const e of [
            ...Array.from({ length: BATCH_EMAILS }, (_, i) => emailOf(i, 0)),
            ...paidTo.keys(),
          ]) {
            const key = velocityKey('e', emailWindowId(e));
            const paidNow = await windowUsage(key, clock, { committedOnly: true });
            const model = paidTo.get(velocityEmail(e)) ?? { n: 0, usd: 0n };
            if (paidNow.n > LIMITS.email.cards || paidNow.usd > LIMITS.email.usd)
              throw new Error(`email ${e} paid ${paidNow.n} / ${paidNow.usd} (limit ${LIMITS.email.cards})`);
            if (paidNow.n !== model.n || paidNow.usd !== model.usd)
              throw new Error(
                `email ${e} committed ${paidNow.n} / ${paidNow.usd}, model ${model.n} / ${model.usd}`,
              );
            for (const src of ['pub', ...orgs.map((o) => `o.${o.orgId}`)]) {
              const seen = await windowUsage(key, clock, { scope: src });
              if (seen.n - paidNow.n > LIMITS.email.cards || seen.usd - paidNow.usd > LIMITS.email.usd)
                throw new Error(
                  `email ${e}: ${src} holds ${seen.n - paidNow.n} (limit ${LIMITS.email.cards})`,
                );
            }
          }
          // (6) property (a): strangers never hold a wallet for more than one invoice lifetime, never on an org route
          const probeLimits = { ...LIMITS, unpaidPerHour: 1_000_000, unpaidPerHourOrg: 1_000_000 };
          velocitySettings.limits = () => probeLimits;
          for (let w = 0; w < WALLETS; w++) {
            const model = paidBy.get(w) ?? { n: 0, usd: 0n };
            const room = model.n + 1 <= LIMITS.wallet.cards && model.usd + 10n * M <= LIMITS.wallet.usd;
            for (const probe of [
              { at: clock, orgId: `probe-${seed}-${probeNo}` },
              { at: clock + 31 * 60_000, orgId: null },
            ]) {
              probeNo++;
              stats.probes++;
              if (room) stats.probesBuyable++;
              const saveNow = clock;
              clock = probe.at;
              let ok = false;
              try {
                const hold = await reserveCards({
                  buyer: wallet(w),
                  ip: `10.${(probeNo >> 16) & 255}.${(probeNo >> 8) & 255}.${probeNo & 255}`,
                  orgId: probe.orgId,
                  cards: [{ micros: 10n * M, email: `probe${probeNo}@owner.example` }],
                });
                ok = true;
                await hold.release();
              } catch (e) {
                if (e instanceof CapacityShed) throw e;
              } finally {
                clock = saveNow;
              }
              if (ok !== room) {
                if (room) stats.probesRefusedWithRoom++;
                throw new Error(
                  `wallet ${w} (${model.n} paid, ${model.usd}) ${probe.orgId ? 'org quote now' : 'public quote at +31 min'}: ${ok ? 'built' : 'refused'}`,
                );
              }
            }
          }
          velocitySettings.limits = () => ({ ...LIMITS });
        }),
        { seed, numRuns: BURSTS, endOnFailure: true, verbose: 1 },
      );
      stats.ms = Date.now() - t0;
      const maxUse = Object.fromEntries(
        Object.entries(stats.maxUse).map(([k, v]) => [k, Math.round(v * 100) / 100]),
      );
      console.log(`velocity property: ${JSON.stringify({ ...stats, maxUse })}`);
      expect(stats.bursts).toBe(BURSTS);
      expect(stats.paidViaOtherSender).toBeGreaterThan(0);
      // with the unpaid caps now shared per client, few wallets reach their limit here in some seeds; the payment
      // limit is driven hard (and asserted reached) in the rationed-caps test below
      expect(stats.paid).toBeGreaterThan(0);
      expect(stats.strangerBuilt).toBeGreaterThan(0);
    }, 900_000);
});

// r2-money-02: unpaid orders expiring read the Provider in the `expiry` lane. Whatever mix of public quotes and junk
// expiry reads comes first in a minute, the fulfilment reserve is still there for paid orders, and expiry reads never
// pass their own cap.
describe('fulfilment budget under junk-expiry load', () => {
  for (const seed of SEEDS)
    test(`seed ${seed}: 200 minutes of random public and expiry traffic`, async () => {
      const budget = providerBudget();
      const floor = httpSettings.expiryFloorPerMin();
      const publicCeiling = budget.perMin - budget.fulfilReserve - floor;
      const st = {
        seed,
        minutes: 0,
        publicTaken: 0,
        expiryTaken: 0,
        expiryAsked: 0,
        fulfilTaken: 0,
        fulfilMin: 99,
      };
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom<Lane>('public', 'public', 'expiry', 'expiry', 'expiry', 'fulfil'), {
            minLength: 10,
            maxLength: 80,
          }),
          async (calls) => {
            await clearKeys('provider:*');
            st.minutes++;
            let expiry = 0;
            let fulfil = 0;
            let pub = 0;
            for (const lane of calls) {
              const ok = await takePermit(laneWindows('provider', lane, budget));
              if (lane === 'expiry') {
                st.expiryAsked++;
                if (ok) expiry++;
              } else if (lane === 'public') {
                if (ok) pub++;
              } else if (ok) fulfil++;
            }
            st.publicTaken += pub;
            // r3-money-03: public quotes never take the expiry floor; what is left of it is there for expiry reads
            // (paid orders may still use it: fulfilment may take the whole budget)
            if (pub > publicCeiling) throw new Error(`public took ${pub} > ceiling ${publicCeiling}`);
            const room = budget.perMin - budget.fulfilReserve - fulfil - pub;
            for (let k = expiry; k < Math.min(floor, budget.laneCaps.expiry, room); k++) {
              if (!(await takePermit(laneWindows('provider', 'expiry', budget))))
                throw new Error(
                  `expiry read ${k + 1} of the floor ${floor} refused after ${pub} public quotes`,
                );
              expiry++;
            }
            // the paid orders of this minute: the reserve is still free for them
            let paidPermits = 0;
            for (let i = 0; i < budget.fulfilReserve; i++)
              if (await takePermit(laneWindows('provider', 'fulfil', budget))) paidPermits++;
            const reserveLeft = Math.max(0, budget.fulfilReserve - fulfil);
            st.expiryTaken += expiry;
            st.fulfilTaken += fulfil + paidPermits;
            st.fulfilMin = Math.min(st.fulfilMin, paidPermits);
            if (expiry > budget.laneCaps.expiry)
              throw new Error(`expiry reads ${expiry} > cap ${budget.laneCaps.expiry}`);
            if (paidPermits < reserveLeft)
              throw new Error(
                `paid orders got ${paidPermits} permits, ${reserveLeft} of the reserve should be left`,
              );
          },
        ),
        { seed, numRuns: 200, endOnFailure: true },
      );
      await clearKeys('provider:*');
      console.log(`fulfil budget property: ${JSON.stringify(st)}`);
    });
});

// Review r3 (r3-money-01/02): the rule "only a proven buyer's own payments touch its wallet window, and every global cap
// is rationed per client", driven straight through reserveCards and countPaidCard with a moving clock.
describe('rationed unpaid-order caps and buyer-only payments', () => {
  const CAP = { pub: 20, org: 15 };
  const SHARES = { net: 10, net48: 10, org: 25, newOrg: 5, newOrgPool: 20 };
  const R3_LIMITS = {
    ...LIMITS,
    // only the wallet's paid-card limit and the unpaid-order caps should bind here
    ip: { cards: 1_000_000, usd: 1_000_000_000n * M },
    email: { cards: 1_000_000, usd: 1_000_000_000n * M },
    org: { cards: 1_000_000, usd: 1_000_000_000n * M },
    unpaidPerHour: CAP.pub,
    unpaidPerHourOrg: CAP.org,
    shares: SHARES,
  };
  const net = shareOf(CAP.pub, SHARES.net);
  const net48 = shareOf(CAP.pub, SHARES.net48);
  const paidOrgShare = shareOf(CAP.org, SHARES.org);
  const newOrgShare = shareOf(CAP.org, SHARES.newOrg);
  const pool = shareOf(CAP.org, SHARES.newOrgPool);
  /** Attackers: six IPv4 networks, and any number of IPv6 /64s inside two /48s. */
  const ATTACK_V4 = ['192.0.2.1', '192.0.2.2', '192.0.2.3', '198.51.100.1', '198.51.100.2', '203.0.113.9'];
  const ATTACK_48 = ['2001:db8:a1', '2001:db8:a2'];
  const LEGIT_IP = '198.18.0.1';
  // within these numbers the attackers together hold at most this much of each cap, and a legit client its share
  const attackPub = ATTACK_V4.length * net + ATTACK_48.length * net48;
  const LEGIT_ORGS = 2;
  const BUYERS = 6;
  /** The one address that sends every smart-wallet payment (an ERC-4337 bundler). */
  const BUNDLER = wallet(99);
  const buyer = (b: number) => wallet(10 + b);

  type Op =
    | { kind: 'legitPub'; b: number }
    | { kind: 'attackV4'; ip: number; b: number; n: number }
    | { kind: 'attackV6'; site: number; net: number; b: number; n: number }
    | { kind: 'legitOrg'; org: number; b: number }
    | { kind: 'attackOrg'; org: number; b: number; n: number };
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    { weight: 2, arbitrary: fc.record({ kind: fc.constant('legitPub' as const), b: fc.nat(BUYERS - 1) }) },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('attackV4' as const),
        ip: fc.nat(ATTACK_V4.length - 1),
        b: fc.nat(BUYERS - 1),
        n: fc.integer({ min: 1, max: 2 }),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('attackV6' as const),
        site: fc.nat(ATTACK_48.length - 1),
        net: fc.nat(65_535),
        b: fc.nat(BUYERS - 1),
        n: fc.integer({ min: 1, max: 2 }),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant('legitOrg' as const),
        org: fc.nat(LEGIT_ORGS - 1),
        b: fc.nat(BUYERS - 1),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('attackOrg' as const),
        org: fc.nat(999),
        b: fc.nat(BUYERS - 1),
        n: fc.integer({ min: 1, max: 2 }),
      }),
    },
  );
  const burstArb3 = fc.record({
    advanceMin: fc.integer({ min: 0, max: 20 }),
    ops: fc.array(opArb, { minLength: 20, maxLength: 60 }),
    pays: fc.array(fc.boolean(), { minLength: 60, maxLength: 60 }),
  });

  for (const seed of SEEDS)
    test(`seed ${seed}: ${BURSTS} bursts of legit and attacking clients`, async () => {
      await resetState();
      velocitySettings.limits = () => ({ ...R3_LIMITS });
      let clock = Date.now();
      velocitySettings.now = () => clock;
      const legitOrgs = Array.from({ length: LEGIT_ORGS }, (_, i) => `legit-${seed}-${i}`);
      const markPaidOrgs = () => Promise.all(legitOrgs.map((o) => getRedis().set(orgPaidKey(o), '1')));
      const st = {
        seed,
        bursts: 0,
        reserved: 0,
        legitBuilt: 0,
        legitRefusedShare: 0,
        legitShed: 0,
        attackBuilt: 0,
        attackRefusedShare: 0,
        attackShed: 0,
        attackTooBig: 0,
        paid: 0,
        overAtPayment: 0,
        maxPub: 0,
        maxOrg: 0,
        maxOrgNew: 0,
        maxNet: 0,
        max48: 0,
        maxOrgShare: 0,
      };
      let paidBy = new Map<number, Use>();
      let built: { orderId: string; b: number; orgId: string | null; micros: bigint }[] = [];
      let orderNo = 0;
      const sharesSeen = new Map<string, number>();
      await fc.assert(
        fc.asyncProperty(burstArb3, async (burst) => {
          if (st.bursts % 5 === 0) {
            await clearKeys('fraud:vel:*');
            paidBy = new Map();
            built = [];
            sharesSeen.clear();
          }
          await markPaidOrgs();
          st.bursts++;
          clock += burst.advanceMin * 60_000;
          const results = await Promise.all(
            burst.ops.map(async (op) => {
              const legit = op.kind === 'legitPub' || op.kind === 'legitOrg';
              const n = 'n' in op ? op.n : 1;
              const ip =
                op.kind === 'attackV4'
                  ? (ATTACK_V4[op.ip] as string)
                  : op.kind === 'attackV6'
                    ? `${ATTACK_48[op.site]}:${op.net.toString(16)}::1`
                    : LEGIT_IP;
              const orgId =
                op.kind === 'legitOrg'
                  ? (legitOrgs[op.org] as string)
                  : op.kind === 'attackOrg'
                    ? `throwaway-${seed}-${op.org}`
                    : null;
              const micros = BigInt(10 + (op.b % 5) * 10) * M;
              try {
                const hold = await reserveCards({
                  buyer: buyer(op.b),
                  ip,
                  orgId,
                  cards: Array.from({ length: n }, (_, k) => ({ micros, email: `${op.kind}${k}@ex.com` })),
                });
                const ids = Array.from({ length: n }, () => `r3-${seed}-${++orderNo}`);
                await hold.commit(
                  ids,
                  ids.map(() => clock + 30 * 60_000),
                );
                for (const id of ids) built.push({ orderId: id, b: op.b, orgId, micros });
                return { legit, out: 'built' as const, ip, orgId };
              } catch (e) {
                if (e instanceof CapacityShed) {
                  if (!(e.retryAfterSec >= 1))
                    throw new Error(`503 without an honest Retry-After: ${e.retryAfterSec}`);
                  return { legit, out: 'shed' as const, ip, orgId };
                }
                if (e instanceof VelocityRefused) return { legit, out: 'refused' as const, ip, orgId };
                if (e instanceof AppError && e.code === 'VALIDATION')
                  return { legit, out: 'tooBig' as const, ip, orgId };
                throw e;
              }
            }),
          );
          for (const r of results) {
            st.reserved++;
            if (r.legit) {
              if (r.out === 'built') st.legitBuilt++;
              else if (r.out === 'shed') st.legitShed++;
              else st.legitRefusedShare++;
            } else if (r.out === 'built') st.attackBuilt++;
            else if (r.out === 'shed') st.attackShed++;
            else if (r.out === 'tooBig') st.attackTooBig++;
            else st.attackRefusedShare++;
            if (r.ip) sharesSeen.set(velocityKey('gn', ipWindowId(r.ip)), net);
            const site = ip48WindowId(r.ip);
            if (site) sharesSeen.set(velocityKey('g48', site), net48);
            if (r.orgId)
              sharesSeen.set(
                velocityKey('go', r.orgId),
                legitOrgs.includes(r.orgId) ? paidOrgShare : newOrgShare,
              );
          }
          // a legit client with share left is never shed while the attackers fill all they can
          if (st.legitShed > 0)
            throw new Error(`a legit client was shed (503) with ${attackPub} public attack places at most`);
          // no client's share and no cap is ever over its size
          const at = (k: string) => windowUsage(k, clock, { windowMs: 3_600_000 });
          for (const [key, size] of sharesSeen) {
            const u = await at(key);
            const kind = key.split(':')[2] as string;
            const stat = kind === 'gn' ? 'maxNet' : kind === 'g48' ? 'max48' : 'maxOrgShare';
            st[stat] = Math.max(st[stat], u.n / size);
            if (u.n > size) throw new Error(`share window ${key} holds ${u.n} (share ${size})`);
          }
          for (const [key, size, stat] of [
            [unpaidKey('pub'), CAP.pub, 'maxPub'],
            [unpaidKey('org'), CAP.org, 'maxOrg'],
            [unpaidKey('orgnew'), pool, 'maxOrgNew'],
          ] as const) {
            const u = await at(key);
            st[stat] = Math.max(st[stat], u.n / size);
            if (u.n > size) throw new Error(`cap ${key} holds ${u.n} (size ${size})`);
          }
          // payments: every one arrives in a transaction sent by one bundler; each counts on its buyer only. The
          // throwaway orgs never pay (an org that pays is a customer with a paid history, and its share costs cards)
          let i = 0;
          const unpaid: typeof built = [];
          for (const o of built) {
            if (o.orgId?.startsWith('throwaway-') || !burst.pays[i++ % burst.pays.length]) {
              unpaid.push(o);
              continue;
            }
            const r = await countPaidCard({
              orderId: o.orderId,
              buyer: buyer(o.b),
              micros: o.micros,
              orgId: o.orgId,
            });
            const u = paidBy.get(o.b) ?? { n: 0, usd: 0n };
            const fits = u.n + 1 <= LIMITS.wallet.cards && u.usd + o.micros <= LIMITS.wallet.usd;
            if ((r === 'counted') !== fits)
              throw new Error(`payment ${r} for buyer ${o.b} at ${u.n} (model ${fits})`);
            if (r === 'counted') {
              paidBy.set(o.b, { n: u.n + 1, usd: u.usd + o.micros });
              st.paid++;
            } else st.overAtPayment++;
          }
          built = unpaid;
          for (let b = 0; b < BUYERS; b++) {
            const paidNow = await windowUsage(velocityKey('w', buyer(b)), clock, { committedOnly: true });
            if (paidNow.n > LIMITS.wallet.cards || paidNow.usd > LIMITS.wallet.usd)
              throw new Error(`buyer ${b} paid ${paidNow.n} / ${paidNow.usd} (limit 6 / 600 USD)`);
          }
          const bundler = await windowUsage(velocityKey('w', BUNDLER), clock);
          if (bundler.n !== 0) throw new Error(`the bundler's wallet window holds ${bundler.n}`);
        }),
        { seed, numRuns: BURSTS, endOnFailure: true },
      );
      console.log(`rationed caps property: ${JSON.stringify(st)}`);
      expect(st.legitShed).toBe(0);
      expect(st.attackShed + st.attackRefusedShare).toBeGreaterThan(0);
      expect(st.maxPub).toBeGreaterThan(0.5);
      expect(st.maxOrgNew).toBe(1);
      expect(st.overAtPayment).toBeGreaterThan(0);
    }, 900_000);
});

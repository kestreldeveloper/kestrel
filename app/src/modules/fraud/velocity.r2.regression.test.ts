// Review round 2 regressions for r2-money-01 and r2-money-02: the PoC (docs/reports/r2/poc-money/velocity.poc.test.ts)
// and the skeptic tests (skeptic-money.test.ts), ported and flipped to assert the SAFE outcome, plus the fix's own
// checks (a landed payment commits the wallet, the global unpaid-order cap, the expiry lane fallback, the catalog
// cache). Every test here FAILED on defcc68 and passes with the fix.
// New exports and settings are read through namespace imports so this file also loads on the old tree.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import {
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  type Hex,
  keccak256,
  type Log,
  parseAbi,
  toHex,
} from 'viem';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { orders } from '../../db/schema';
import * as ratelimit from '../../lib/ratelimit';
import { closeRedis, getRedis } from '../../lib/redis';
import { currentLane, laneWindows, runInLane, takePermit } from '../../lib/upstream';
import { advanceOrder, orderDeps, orderSettings } from '../orders/advance';
import { getOpenBuiltOp, getOrder, submitTx } from '../orders/repository';
import { closeOrdersQueue } from '../orders/worker';
import { getProvider, ProviderError } from '../provider';
import * as providerHttp from '../provider/http';
import { mockProvider } from '../provider/mock';
import * as velocity from './velocity';
import {
  app,
  batchPay,
  call,
  clearKeys,
  FEE_SAFE,
  installStubs,
  newOrg,
  orgQuote,
  quote,
  removeStubs,
  resetState,
  upstream,
  wallet,
} from './velocity.testkit';

// biome-ignore lint/suspicious/noExplicitAny: exports and settings that only exist after the fix
const v = velocity as any;
// biome-ignore lint/suspicious/noExplicitAny: exports and settings that only exist after the fix
const rl = ratelimit as any;
// biome-ignore lint/suspicious/noExplicitAny: settings that only exist after the fix
const cfg = config as any;
const vs = velocity.velocitySettings as Record<string, unknown> & typeof velocity.velocitySettings;
const savedVel = { ...velocity.velocitySettings };
const savedRl = { ...ratelimit.rateLimitSettings };
const savedDeps = { ...orderDeps };
const savedOrderSettings = { ...orderSettings };
const MIN = 60_000;
const DAY = 24 * 3_600_000;

beforeAll(() => runMigrations(config.DATABASE_URL));
beforeEach(async () => {
  installStubs();
  await resetState();
});
afterEach(() => {
  removeStubs();
  Object.assign(velocity.velocitySettings, savedVel);
  Object.assign(ratelimit.rateLimitSettings, savedRl);
  Object.assign(orderDeps, savedDeps);
  Object.assign(orderSettings, savedOrderSettings);
});
afterAll(async () => {
  await closeOrdersQueue();
  await closeRedis();
  await closeDb();
});

const liftRequestLimits = () => {
  ratelimit.rateLimitSettings.orderRoutesPerIpMin = () => 100_000;
  ratelimit.rateLimitSettings.orderRoutesPerOrgMin = () => 100_000;
};

describe('r2-money-01: a stranger cannot spend a wallet daily window', () => {
  test('PoC: ten stranger quotes naming the org paying wallet do not stop its batch pay or its org quotes', async () => {
    const org = await newOrg('Victim Corp');
    const orgWallet = wallet(42);
    let built = 0;
    for (let i = 0; i < config.VELOCITY_CARDS_PER_DAY; i++) {
      const r = await quote({
        buyer: orgWallet,
        email: `junk${i}@stranger.example`,
        ip: ['203.0.113.7', '203.0.113.8'][i % 2],
      });
      if (r.status === 201) built++;
    }
    await clearKeys('rl:*');
    const pay = await batchPay(org, {
      buyer: orgWallet,
      emails: ['alice@victim.example', 'bob@victim.example'],
      ip: '198.51.100.20',
    });
    const single = await orgQuote(org, {
      buyer: orgWallet,
      email: 'carol@victim.example',
      ip: '198.51.100.20',
    });
    console.log(
      `[r2-money-01] stranger quotes built: ${built}; org batch pay ${pay.status}; org single quote ${single.status}`,
    );
    expect(built).toBe(config.VELOCITY_CARDS_PER_DAY);
    expect(pay.status).toBe(200); // defcc68: 429 w_cards
    expect(single.status).toBe(201); // defcc68: 429
  });

  test('skeptic: two unpaid 1,000 USD stranger quotes hold the victim wallet only until their invoices expire', async () => {
    const t0 = Date.now();
    let clock = t0;
    vs.now = () => clock;
    const victim = wallet(77);
    const a = await quote({ buyer: victim, email: 'x1@junk.example', usd: '1000', ip: '203.0.113.9' });
    const b = await quote({ buyer: victim, email: 'x2@junk.example', usd: '1000', ip: '203.0.113.9' });
    expect([a.status, b.status]).toEqual([201, 201]);
    const expiry = Math.max(...(await invoiceExpiries([a, b])));
    const tries: Record<string, number> = {};
    for (const [label, at] of [
      ['+0 (inside the invoice lifetime)', t0],
      ['invoice expiry + 1 s', expiry + 1_000],
      ['+601 s past expiry', expiry + 601_000],
      ['+23 h', t0 + 23 * 3_600_000],
    ] as const) {
      clock = at;
      await clearKeys('rl:*');
      const r = await quote({
        buyer: victim,
        email: `me${at}@victim.example`,
        usd: '20',
        ip: '198.51.100.20',
      });
      tries[label] = r.status;
    }
    console.log(
      `[skeptic-01] invoice lifetime ${Math.round((expiry - t0) / MIN)} min; victim's own $20 quote: ${JSON.stringify(tries)}`,
    );
    // property (a): at most one invoice lifetime (<= 30 min from when the invoice was made), never 24 h
    expect(expiry - t0).toBeLessThanOrEqual(30 * MIN + 5_000);
    expect(tries['invoice expiry + 1 s']).toBe(201); // defcc68: 429
    expect(tries['+601 s past expiry']).toBe(201); // defcc68: 429
    expect(tries['+23 h']).toBe(201); // defcc68: 429
  });

  test('skeptic: the org pays from its known wallet after stranger quotes, not only from a fresh one', async () => {
    const org = await newOrg('Victim Corp');
    const known = wallet(42);
    const fresh = wallet(43);
    for (let i = 0; i < 2; i++)
      await quote({ buyer: known, email: `j${i}@junk.example`, usd: '1000', ip: '203.0.113.10' });
    await clearKeys('rl:*');
    const blocked = await batchPay(org, { buyer: known, emails: ['a@victim.example'], ip: '198.51.100.21' });
    await clearKeys('rl:*');
    const escaped = await batchPay(org, { buyer: fresh, emails: ['b@victim.example'], ip: '198.51.100.21' });
    console.log(`[skeptic-01] org batch pay: known wallet ${blocked.status}, fresh wallet ${escaped.status}`);
    expect(blocked.status).toBe(200); // defcc68: 429
    expect(escaped.status).toBe(200);
  });

  test('the wallet window counts what the wallet PAYS: committed only when a payment from it lands', async () => {
    const buyer = wallet(5);
    const r = await quote({ buyer, email: 'pay@buyer.example', ip: '198.51.100.30' });
    expect(r.status).toBe(201);
    const key = velocity.velocityKey('w', buyer);
    const committed = async (k = key) =>
      (await getRedis().zrange(k, '0', '-1')).filter((m) => m.startsWith('c|')).length;
    const beforePay = await committed();
    const status = await landWith(r.body.orderId as string, buyer);
    const afterPay = await committed();
    const holds = (await getRedis().zrange(key, '0', '-1')).filter((m) => !m.startsWith('c|')).length;
    console.log(
      `[r2-money-01] committed on the wallet: built ${beforePay}, after the payment landed ${afterPay} (order ${status}); holds left ${holds}`,
    );
    expect(beforePay).toBe(0); // defcc68: 1 (built counts 24 h)
    expect(status).toBe('landed');
    expect(afterPay).toBe(1);
    expect(holds).toBe(0);
  });

  // Superseded by r3-money-01: the sender (tx.from) is a bundler or relayer for smart wallets, never a key. The deposit
  // and the fee here move the BUYER's own USDG, so the paid card counts on the buyer and on nothing else. A stranger
  // funding a deposit that names the victim does not land at all (no fee Transfer from the victim): see
  // velocity.r3.regression.test.ts.
  test('a payment of the buyer funds relayed by another address counts on the buyer, never on the sender', async () => {
    const victim = wallet(6);
    const stranger = wallet(66);
    const r = await quote({ buyer: victim, email: 'proxy@junk.example', ip: '198.51.100.31' });
    expect(r.status).toBe(201);
    const status = await landWith(r.body.orderId as string, victim, stranger);
    const c = async (w: string) =>
      (await getRedis().zrange(velocity.velocityKey('w', w), '0', '-1')).filter((m) => m.startsWith('c|'))
        .length;
    console.log(
      `[r2-money-01] relayed payment: order ${status}; buyer committed ${await c(victim)}, sender ${await c(stranger)}`,
    );
    expect(status).toBe('landed');
    expect(await c(victim)).toBe(1);
    expect(await c(stranger)).toBe(0); // c61b131: 1 (counted on tx.from)
  });

  test('a payment past the wallet limit lands (it is on chain) and is held for review, never counted over the limit', async () => {
    const buyer = wallet(7);
    vs.limits = () => ({ ...savedVel.limits(), wallet: { cards: 1, usd: config.VELOCITY_USD_PER_DAY } });
    // two orders built at once for one wallet: a public one, and one through the wallet owner's org (org routes do
    // not count public holds, so a stranger's public quote can never block the org)
    const a = await quote({ buyer, email: 'a1@buyer.example', ip: '198.51.100.32' });
    const org = await newOrg('Own Org');
    const b = await orgQuote(org, { buyer, email: 'a2@buyer.example', ip: '198.51.100.33' });
    expect([a.status, b.status]).toEqual([201, 201]);
    const first = await landWith(a.body.orderId as string, buyer);
    const second = await landWith(b.body.orderId as string, buyer);
    const row = await getOrder(b.body.orderId as string);
    const committed = (await getRedis().zrange(velocity.velocityKey('w', buyer), '0', '-1')).filter((m) =>
      m.startsWith('c|'),
    ).length;
    await clearKeys('rl:*');
    const after = await orgQuote(org, { buyer, email: 'a3@buyer.example', ip: '198.51.100.33' });
    console.log(
      `[r2-money-01] wallet limit 1, two orders built: first paid -> ${first}, second paid -> ${second} (${row?.reviewReason}); committed ${committed}; next org quote ${after.status}`,
    );
    expect(first).toBe('landed');
    expect(second).toBe('review'); // defcc68: landed (built counted, nothing checked at payment)
    expect(row?.reviewReason).toBe('wallet_limit_at_payment');
    expect(committed).toBe(1);
    expect(after.status).toBe(429); // the paid card fills the window for the org too
  });
});

describe('r2-money-02: IPv6 /48 tier, global unpaid cap, expiry lane, catalog cache', () => {
  test('PoC: the /64s of one /48 share a /48 bucket in the request rate limit and the network window', async () => {
    const perMin = ratelimit.rateLimitSettings.orderRoutesPerIpMin();
    const subnets = 10;
    let built = 0;
    let limited = 0;
    for (let s = 1; s <= subnets; s++)
      for (let i = 0; i < perMin; i++) {
        const r = await quote({
          buyer: wallet(1000 + s * 100 + i),
          email: `r${s}-${i}@ex.com`,
          ip: `2001:db8:4663:${s.toString(16)}::${(i + 1).toString(16)}`,
        });
        if (r.status === 201) built++;
        if (r.status === 429) limited++;
      }
    const sites = new Set(
      Array.from({ length: subnets }, (_, s) => rl.ipBucket48?.(`2001:db8:4663:${(s + 1).toString(16)}::1`)),
    );
    const windows48 = new Set(
      Array.from({ length: subnets }, (_, s) => v.ip48WindowId?.(`2001:db8:4663:${(s + 1).toString(16)}::1`)),
    );
    const mult = Number(cfg.IPV6_48_MULTIPLIER);
    console.log(
      `[r2-money-02] ${subnets} /64s x ${perMin} quotes in one /48: built=${built} 429=${limited}; /48 buckets=${sites.size}, /48 windows=${windows48.size}; /48 limit ${perMin * mult}/min`,
    );
    expect(sites.size).toBe(1);
    expect([...sites][0]).toBe('2001:0db8:4663::/48');
    expect(windows48.size).toBe(1);
    expect(windows48.has(undefined)).toBe(false);
    expect(rl.ipBucket48?.('203.0.113.9')).toBeNull(); // IPv4 keeps one tier
    expect(mult).toBe(8);
    expect(built).toBeLessThanOrEqual(perMin * mult); // defcc68: 100
    expect(limited).toBeGreaterThan(0); // defcc68: 0
  });

  test('the /48 network window caps cards at the multiple of the /64 window', async () => {
    liftRequestLimits();
    const perNet = config.VELOCITY_CARDS_PER_IP_DAY;
    const mult = Number(cfg.IPV6_48_MULTIPLIER) || 8;
    let built = 0;
    let n = 0;
    for (let s = 1; s <= mult + 2; s++)
      for (let i = 0; i < perNet - 2; i++) {
        n++;
        const r = await quote({
          buyer: wallet(5000 + n),
          email: `w${n}@ex.com`,
          ip: `2001:db8:77:${s.toString(16)}::${(i + 1).toString(16)}`,
        });
        if (r.status === 201) built++;
      }
    console.log(
      `[r2-money-02] ${n} quotes over ${mult + 2} /64s of one /48: built ${built} (/48 limit ${perNet * mult})`,
    );
    expect(built).toBeLessThanOrEqual(perNet * mult); // defcc68: 180
  });

  test('past the unpaid-order cap public quotes get 503 + Retry-After before any Provider call; org routes keep their share', async () => {
    liftRequestLimits();
    const cap = 5;
    vs.limits = () => ({ ...savedVel.limits(), unpaidPerHour: cap, unpaidPerHourOrg: 3 });
    const res = [];
    for (let i = 0; i < cap + 3; i++)
      res.push(await quote({ buyer: wallet(300 + i), email: `g${i}@ex.com`, ip: `198.51.100.${40 + i}` }));
    const statuses = res.map((r) => r.status);
    const shed = res.filter((r) => r.status === 503);
    const org = await newOrg('Busy Day Corp');
    const o = await orgQuote(org, { buyer: wallet(399), email: 'o@org.example', ip: '198.51.100.90' });
    console.log(
      `[r2-money-02] unpaid cap ${cap}: ${JSON.stringify(statuses)}; retry-after ${shed[0]?.headers.get('retry-after')}; providerQuotes ${upstream.providerQuotes}; org quote ${o.status}; defaults: public ${cfg.UNPAID_ORDERS_PER_HOUR}/h, org ${cfg.UNPAID_ORDERS_PER_HOUR_ORG}/h`,
    );
    expect(statuses.filter((s) => s === 201).length).toBe(cap);
    expect(shed.length).toBe(3); // defcc68: 0
    expect(Number(shed[0]?.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(shed[0]?.body.error.code).toBe('NO_CAPACITY');
    expect(upstream.providerQuotes).toBe(cap + 1); // the shed ones never reached the Provider (+1: the org quote)
    expect(o.status).toBe(201);
    // the default cap sheds well before the public Provider lane is full (2 calls a quote)
    const publicPerMin = config.PROVIDER_RATE_PER_MIN - config.PROVIDER_FULFIL_RESERVE_PER_MIN;
    expect((Number(cfg.UNPAID_ORDERS_PER_HOUR) * 2) / 60).toBeLessThan(publicPerMin);
  });

  test('skeptic: a junk built order past its invoice expiry reads the Provider from the expiry lane, never fulfil', async () => {
    const r = await quote({ buyer: wallet(900), email: 'junk@junk.example', ip: '2001:db8:4663:1::1' });
    expect(r.status).toBe(201);
    const { status, lanes } = await expireJunk(r.body.orderId as string);
    console.log(
      `[skeptic-02] junk order -> ${status}; Provider invoiceState calls by lane: ${JSON.stringify(lanes)}`,
    );
    expect(status).toBe('expired');
    expect(lanes).not.toContain('fulfil'); // defcc68: ['fulfil']
    expect(lanes).toEqual(['expiry']);
  });

  test('skeptic: a full public lane plus junk expiry leaves a paid order its issue permit', async () => {
    const r = await quote({ buyer: wallet(901), email: 'junk2@junk.example', ip: '2001:db8:4663:2::1' });
    const { lanes } = await expireJunk(r.body.orderId as string);
    const junkLane = (lanes[0] ?? 'fulfil') as Parameters<typeof laneWindows>[1];
    await clearKeys('provider:*');
    // biome-ignore lint/suspicious/noExplicitAny: the expiry cap only exists after the fix
    const expiryCap = (providerHttp.httpSettings as any).expiryPerMin?.() ?? undefined;
    const b = {
      perMin: config.PROVIDER_RATE_PER_MIN,
      fulfilReserve: config.PROVIDER_FULFIL_RESERVE_PER_MIN,
      laneCaps: expiryCap === undefined ? {} : { expiry: expiryCap },
    };
    let pub = 0;
    for (let i = 0; i < 40; i++) if (await takePermit(laneWindows('provider', 'public', b))) pub++;
    let junkExpiry = 0;
    for (let i = 0; i < pub / 2; i++)
      if (await takePermit(laneWindows('provider', junkLane, b))) junkExpiry++;
    const paidIssue = await takePermit(laneWindows('provider', 'fulfil', b));
    console.log(
      `[skeptic-02] per minute: public ${pub}, junk expiry (${junkLane} lane) ${junkExpiry}, paid order's issue permit: ${paidIssue}`,
    );
    expect(pub).toBe(16);
    expect(paidIssue).toBe(true); // defcc68: false
  });

  test('an expiry read refused for want of a permit expires the order on its own invoice expiry, without the 30 min tail', async () => {
    const r = await quote({ buyer: wallet(902), email: 'junk3@junk.example', ip: '198.51.100.60' });
    const id = r.body.orderId as string;
    const [row] = await getDb().select().from(orders).where(eq(orders.id, id));
    if (!row) throw new Error('order not stored');
    let calls = 0;
    orderDeps.provider = () => ({
      ...mockProvider,
      invoiceState: async () => {
        calls++;
        throw new ProviderError('not_sent', 'rate');
      },
    });
    orderDeps.logs = () => ({ getBlockNumber: async () => 100n, getLogs: async () => [] }) as never;
    // biome-ignore lint/suspicious/noExplicitAny: the setting only exists after the fix
    const grace = Number((orderSettings as any).expiryNoReadGraceSec?.() ?? 300);
    orderDeps.now = () => row.invoiceExpiresAt.getTime() + grace * 1000 + 1_000;
    const status = await runInLane('fulfil', () => advanceOrder(id));
    console.log(
      `[r2-money-02] no permit for the expiry read, ${grace + 1} s past the invoice: ${status} (${calls} call)`,
    );
    expect(status).toBe('expired'); // defcc68: built (retried on every sweep until the 30 min tail)
  });

  test('GET /v1/catalog is served from a server-side cache: one Provider call for many requests', async () => {
    const provider = getProvider();
    const real = provider.catalog;
    let calls = 0;
    provider.catalog = async () => {
      calls++;
      return real.call(provider);
    };
    try {
      // biome-ignore lint/suspicious/noExplicitAny: the cache only exists after the fix
      const routes = (await import('../checkout/routes')) as any;
      routes.catalogCache?.clear();
      const res = await Promise.all(Array.from({ length: 20 }, () => app.request('/v1/catalog')));
      for (let i = 0; i < 10; i++) await app.request('/v1/catalog');
      console.log(`[r2 catalog] 30 GET /v1/catalog: Provider catalog calls ${calls}`);
      expect(res.every((x) => x.status === 200)).toBe(true);
      expect(calls).toBe(1); // defcc68: 30
    } finally {
      provider.catalog = real;
    }
  });
});

describe('r2: checkout POSTs read JSON only', () => {
  test('a form-encoded or text body gets 415 before any reservation or upstream call', async () => {
    const body = JSON.stringify({
      buyer: wallet(1),
      productId: 'visa-us-virtual',
      amountUsd: '20',
      recipientEmail: 'a@b.co',
    });
    const res = await Promise.all(
      ['/v1/checkout/quote', '/v1/topup/quote', '/v1/checkout/ord_x/submitted'].map((path) =>
        call('POST', path, { body, type: 'text/plain', ip: '198.51.100.99' }),
      ),
    );
    console.log(
      `[r2 json-only] text/plain POSTs: ${res.map((r) => r.status).join(', ')}; providerQuotes ${upstream.providerQuotes}`,
    );
    expect(res.map((r) => r.status)).toEqual([415, 415, 415]); // defcc68: 201, 4xx/5xx, 202
    expect(upstream.providerQuotes).toBe(0);
  });
});

// ---------- helpers ----------

async function invoiceExpiries(rs: { body: Record<string, unknown> }[]): Promise<number[]> {
  const out: number[] = [];
  for (const r of rs) {
    const [row] = await getDb()
      .select()
      .from(orders)
      .where(eq(orders.id, r.body.orderId as string));
    if (row) out.push(row.invoiceExpiresAt.getTime());
  }
  return out;
}

/** Runs the money worker's step (fulfil lane) on a junk order past its invoice; returns the lanes of its reads. */
async function expireJunk(orderId: string): Promise<{ status: string | null; lanes: string[] }> {
  const [row] = await getDb().select().from(orders).where(eq(orders.id, orderId));
  if (!row) throw new Error('order not stored');
  const lanes: string[] = [];
  orderDeps.provider = () => ({
    ...mockProvider,
    invoiceState: async (id: string) => {
      lanes.push(currentLane());
      return mockProvider.invoiceState(id);
    },
  });
  orderDeps.logs = () => ({ getBlockNumber: async () => 100n, getLogs: async () => [] }) as never;
  orderDeps.now = () => row.invoiceExpiresAt.getTime() + 1_000;
  const status = await runInLane('fulfil', () => advanceOrder(orderId)); // what processMoneyJob does
  Object.assign(orderDeps, savedDeps);
  return { status, lanes };
}

const USDG = config.USDG_ADDRESS.toLowerCase() as Hex;
const depositAbi = parseAbi([
  'event RelayErc20Deposit(address from, address token, uint256 amount, bytes32 id)',
]);
const log = (address: string, topics: Hex[], data: Hex, i: number, tx: Hex): Log<bigint, number, false> => ({
  address: address as Hex,
  topics: topics as [Hex, ...Hex[]],
  data,
  blockHash: keccak256(toHex('block')),
  blockNumber: 10n,
  logIndex: i,
  transactionHash: tx,
  transactionIndex: 0,
  removed: false,
});

/**
 * Puts the order's payment on a fake chain (approve-free: the deposit event with depositor = buyer and the fee
 * Transfer, sent by `sender`), reports the hash, and runs the worker. Returns the order status.
 */
async function landWith(orderId: string, buyer: string, sender = buyer): Promise<string | null> {
  const op = await getOpenBuiltOp(orderId);
  const order = await getOrder(orderId);
  if (!op || !order) throw new Error('no built order');
  const tx = keccak256(toHex(`pay-${orderId}`));
  const transfer = (to: string, value: bigint, i: number) =>
    log(
      USDG,
      encodeEventTopics({
        abi: erc20Abi,
        eventName: 'Transfer',
        args: { from: buyer as Hex, to: to as Hex },
      }) as Hex[],
      encodeAbiParameters([{ type: 'uint256' }], [value]),
      i,
      tx,
    );
  const logs = [
    transfer(op.depository, op.amountIn, 0),
    log(
      op.depository,
      encodeEventTopics({ abi: depositAbi, eventName: 'RelayErc20Deposit' }) as Hex[],
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
        [buyer as Hex, USDG, op.amountIn, order.relayRequestId as Hex],
      ),
      1,
      tx,
    ),
    transfer(FEE_SAFE, op.feeAmount, 2),
  ];
  orderDeps.receipts = () => ({
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash.toLowerCase() !== tx.toLowerCase()) throw new Error('TransactionReceiptNotFoundError');
      return { status: 'success', logs, blockNumber: 10n } as never;
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      if (hash.toLowerCase() !== tx.toLowerCase()) throw new Error('TransactionNotFoundError');
      return {
        from: sender,
        to: op.depository,
        value: 0n,
        input: '0x',
        chainId: orderSettings.chainId(),
      } as never;
    },
  });
  orderDeps.logs = () => ({ getBlockNumber: async () => 100n, getLogs: async () => [] }) as never;
  orderDeps.relayStatus = async () => 'pending';
  orderDeps.alert = async () => false;
  await submitTx(orderId, tx);
  const status = await advanceOrder(orderId);
  Object.assign(orderDeps, savedDeps);
  return status;
}

void DAY;

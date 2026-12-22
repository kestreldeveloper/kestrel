// Review round 3, velocity and limits (r3-money-01 to r3-money-05, the org-creation limit and the ETH batch path).
// The rule this area now follows: only a proven buyer's own payments touch its wallet window, and every global cap
// is rationed per client. The PoCs of the review and of its skeptic are ported here with the SAFE outcome asserted:
// tests marked "PoC" FAILED on 5f6b967 and pass with the fix; tests marked "control" pass on both (they pin what the
// fix relies on). New exports and settings are read through namespace imports so this file also loads on the old tree.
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
import * as configModule from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { orders } from '../../db/schema';
import * as ratelimit from '../../lib/ratelimit';
import { closeRedis, getRedis } from '../../lib/redis';
import * as upstreamLib from '../../lib/upstream';
import { advanceOrder, orderDeps, orderSettings } from '../orders/advance';
import { matchPayment, type Sent } from '../orders/attribution';
import { attachPayment } from '../orders/owner';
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
  wallet,
} from './velocity.testkit';

const { config } = configModule;
// biome-ignore lint/suspicious/noExplicitAny: exports and settings that only exist after the fix
const v = velocity as any;
// biome-ignore lint/suspicious/noExplicitAny: settings that only exist after the fix
const cfg = config as any;
// biome-ignore lint/suspicious/noExplicitAny: exports that only exist after the fix
const ph = providerHttp as any;
const savedVel = { ...velocity.velocitySettings };
const savedRl = { ...ratelimit.rateLimitSettings };
const savedDeps = { ...orderDeps };
const savedOrderSettings = { ...orderSettings };
const ENTRYPOINT = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';
const MIN = 60_000;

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

const paidOn = async (w: string) =>
  (await getRedis().zrange(velocity.velocityKey('w', w), '0', '-1')).filter((m) => m.startsWith('c|')).length;

describe('r3-money-01: a paid card counts on the order buyer, never on tx.from', () => {
  test('PoC: eleven smart-account buyers paying through one bundler EOA all land, one paid card each', async () => {
    const BUNDLER = wallet(777_777);
    const n = config.VELOCITY_CARDS_PER_DAY + 1;
    const statuses: string[] = [];
    for (let i = 0; i < n; i++) {
      const buyer = wallet(10_000 + i);
      const r = await quote({ buyer, email: `sa${i}@shop.example`, ip: `198.51.100.${10 + i}` });
      expect(r.status).toBe(201);
      statuses.push(
        String(await landWith(r.body.orderId as string, { buyer, sender: BUNDLER, to: ENTRYPOINT })),
      );
    }
    const onBuyers = (
      await Promise.all(Array.from({ length: n }, (_, i) => paidOn(wallet(10_000 + i))))
    ).reduce((a, b) => a + b, 0);
    console.log(
      `[r3-money-01] ${n} buyers, one bundler as tx.from: ${JSON.stringify(statuses)}; paid on bundler ${await paidOn(BUNDLER)}, on buyers ${onBuyers}`,
    );
    expect(statuses.every((s) => s === 'landed')).toBe(true); // 5f6b967: the 11th went to review
    expect(await paidOn(BUNDLER)).toBe(0); // 5f6b967: 10
    expect(onBuyers).toBe(n); // 5f6b967: 0
  });

  test('PoC: one buyer paying through a bundler fills its OWN window: its next quote is refused, the bundler is untouched', async () => {
    const BUNDLER = wallet(777_778);
    const buyer = wallet(11_000);
    const lim = config.VELOCITY_CARDS_PER_DAY;
    const statuses: string[] = [];
    for (let i = 0; i < lim; i++) {
      // the earlier orders are paid: their quote holds left the wallet window at payment
      const r = await quote({ buyer, email: `own${i}@shop.example`, ip: `198.51.100.${60 + i}` });
      expect(r.status).toBe(201);
      statuses.push(
        String(await landWith(r.body.orderId as string, { buyer, sender: BUNDLER, to: ENTRYPOINT })),
      );
    }
    const next = await quote({ buyer, email: 'one-more@shop.example', ip: '198.51.100.99' });
    console.log(
      `[r3-money-01] one buyer via a bundler: ${JSON.stringify(statuses)}; paid on buyer ${await paidOn(buyer)}, on bundler ${await paidOn(BUNDLER)}; next quote ${next.status}`,
    );
    expect(statuses.every((s) => s === 'landed')).toBe(true);
    expect(await paidOn(buyer)).toBe(lim); // 5f6b967: 0 (all on the bundler)
    expect(await paidOn(BUNDLER)).toBe(0); // 5f6b967: 10
    expect(next.status).toBe(429); // 5f6b967: 201 (the buyer's window never saw its paid cards)
  });

  test('control: buyers paying from their own EOA or EIP-7702 account (tx.from = buyer) all land', async () => {
    const statuses: string[] = [];
    for (let i = 0; i < config.VELOCITY_CARDS_PER_DAY; i++) {
      const buyer = wallet(12_000 + i);
      const r = await quote({ buyer, email: `eoa${i}@shop.example`, ip: `198.51.100.${120 + i}` });
      statuses.push(String(await landWith(r.body.orderId as string, { buyer, sender: buyer, to: buyer })));
    }
    expect(statuses.every((s) => s === 'landed')).toBe(true);
  });

  test('control: a stranger deposit naming the victim does not land without a fee Transfer FROM the victim', () => {
    const victim = wallet(30_001) as Hex;
    const stranger = wallet(30_002) as Hex;
    const depository = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
    const id = keccak256(toHex('rid'));
    const tx = keccak256(toHex('stranger-pays'));
    const logs = paymentLogs({
      funder: stranger,
      depositor: victim,
      depository,
      amount: 1_000_000n,
      fee: 15_000n,
      id,
      tx,
    });
    const sent: Sent[] = [
      {
        hash: tx,
        tx: { from: stranger, to: depository, value: 0n, input: '0x', chainId: 4663 } as never,
        receipt: { status: 'success', logs, blockNumber: 10n } as never,
      },
    ];
    const m = matchPayment(
      sent,
      {
        chainId: 4663,
        payer: victim,
        asset: 'USDG',
        usdg: config.USDG_ADDRESS,
        rows: [{ orderId: 'ord_x', depositId: id, depository, amount: 1_000_000n }],
        fee: { amount: 15_000n, to: FEE_SAFE },
        contract: null,
        allowedDepositories: [depository],
      },
      () => false,
    );
    expect(m.ok).toBe(false);
    // since audit MON-01 the deposit itself is refused first: the stranger, not the victim, funded it
    if (!m.ok) expect(m.reason).toBe('deposit_mismatch');
  });

  test('PoC: production refuses to boot with KESTREL_FEE_BPS=0 (a zero fee proves nothing about who paid)', () => {
    const boot = (fee: string) => {
      try {
        configModule.loadConfig({ ...process.env, NODE_ENV: 'production', KESTREL_FEE_BPS: fee });
        return 'ok';
      } catch (e) {
        return (e as Error).message;
      }
    };
    console.log(`[r3-money-01] production boot with fee 150: ${boot('150')}; with fee 0: ${boot('0')}`);
    expect(boot('150')).toBe('ok');
    expect(boot('0')).toContain('KESTREL_FEE_BPS'); // 5f6b967: ok
  });

  test('PoC (r3-money-06): counting is idempotent per order, and an over-limit answer is kept for the landed step', async () => {
    const buyer = wallet(13_000);
    const lim = config.VELOCITY_CARDS_PER_DAY;
    for (let i = 0; i < lim; i++)
      expect(await velocity.countPaidCard({ orderId: `ord_i${i}`, buyer, micros: 1_000_000n } as never)).toBe(
        'counted',
      );
    expect(await velocity.countPaidCard({ orderId: 'ord_i0', buyer, micros: 1_000_000n } as never)).toBe(
      'counted',
    );
    expect(await velocity.countPaidCard({ orderId: 'ord_over', buyer, micros: 1_000_000n } as never)).toBe(
      'over_limit',
    );
    expect(await velocity.countPaidCard({ orderId: 'ord_over', buyer, micros: 1_000_000n } as never)).toBe(
      'over_limit',
    );
    expect(await paidOn(buyer)).toBe(lim);
    expect(String(await velocity.paymentCounted('ord_over'))).toBe('over'); // 5f6b967: true (no answer kept)
  });
});

describe('r3-money-02: every global unpaid-order cap is rationed per client', () => {
  test('PoC: three IPv6 /48s fill only their shares: a real buyer from another network still gets a quote', async () => {
    const cap = config.UNPAID_ORDERS_PER_HOUR;
    const share48 = velocity.shareOf?.(cap, Number(cfg.UNPAID_SHARE_NET48_PCT)) ?? cap;
    let built = 0;
    let n = 0;
    let firstRefusal = '';
    for (let site = 1; site <= 3; site++)
      for (let net = 1; net <= 8; net++)
        for (let i = 0; i < 10; i++) {
          n++;
          const r = await quote({
            buyer: wallet(20_000 + n),
            email: `junk${n}@throwaway.example`,
            ip: `2001:db8:${(0x100 + site).toString(16)}:${net.toString(16)}::${(i + 1).toString(16)}`,
          });
          if (r.status === 201) built++;
          else if (!firstRefusal)
            firstRefusal = `${r.status} ${r.body.error?.code} retry-after ${r.headers.get('retry-after')}`;
        }
    const victim = await quote({ buyer: wallet(29_999), email: 'real@buyer.example', ip: '192.0.2.50' });
    console.log(
      `[r3-money-02] ${n} junk quotes from 3 /48s: built ${built} (3 x /48 share ${share48}, cap ${cap}); first refusal ${firstRefusal}; real buyer ${victim.status}`,
    );
    expect(built).toBeLessThanOrEqual(3 * share48);
    expect(victim.status).toBe(201); // 5f6b967: 503
  });

  test('PoC: self-made orgs share a small pool: an org with a landed payment still quotes and pays a batch', async () => {
    const realOrg = await newOrg('Real Customer Inc', { ip: '192.0.2.60' });
    // the real org has a paid history: one of its orders landed
    const first = await orgQuote(realOrg, {
      buyer: wallet(49_997),
      email: 'first@real.example',
      ip: '192.0.2.60',
    });
    expect(first.status).toBe(201);
    expect(
      await landWith(first.body.orderId as string, {
        buyer: wallet(49_997),
        sender: wallet(49_997),
        to: wallet(49_997),
      }),
    ).toBe('landed');
    const capOrg = config.UNPAID_ORDERS_PER_HOUR_ORG;
    const perOrg = config.VELOCITY_CARDS_PER_ORG_DAY;
    const shells = [];
    for (let i = 0; i < Math.ceil(capOrg / perOrg); i++)
      shells.push(await newOrg(`Shell ${i}`, { ip: `2001:db8:${(0x300 + i).toString(16)}::1` }));
    let built = 0;
    let n = 0;
    for (const [k, o] of shells.entries())
      for (let i = 0; i < perOrg; i++) {
        n++;
        if (i % 25 === 0) await clearKeys('rl:*');
        const r = await orgQuote(o, {
          buyer: wallet(40_000 + n),
          email: `x${n}@throwaway.example`,
          ip: `2001:db8:${(0x200 + k).toString(16)}:${((i % 8) + 1).toString(16)}::${n.toString(16)}`,
        });
        if (r.status === 201) built++;
      }
    await clearKeys('rl:*');
    const q = await orgQuote(realOrg, { buyer: wallet(49_999), email: 'cfo@real.example', ip: '192.0.2.60' });
    const pay = await batchPay(realOrg, {
      buyer: wallet(49_998),
      emails: ['a@real.example', 'b@real.example'],
      ip: '192.0.2.61',
    });
    const pool = velocity.shareOf?.(capOrg, Number(cfg.UNPAID_NEW_ORG_POOL_PCT)) ?? capOrg;
    console.log(
      `[r3-money-02] ${shells.length} self-made orgs built ${built} unpaid orders (new-org pool ${pool} of ${capOrg}); paid org quote ${q.status}; batch pay ${pay.status} ${pay.body.error?.code ?? ''}`,
    );
    expect(built).toBeLessThanOrEqual(pool); // 5f6b967: the whole org cap
    expect(q.status).toBe(201); // 5f6b967: 503
    expect(pay.status).toBe(200); // 5f6b967: 503
  }, 30_000); // hundreds of real quotes: close to the default 5 s on a busy server

  test('PoC: an unpaid order leaves the cap when its invoice expires, not one hour after it was built', async () => {
    const cap = 3;
    const base = Date.now();
    let offset = 0;
    velocity.velocitySettings.limits = () =>
      ({ ...savedVel.limits(), unpaidPerHour: cap, shares: { net: 100, net48: 100 } }) as never;
    velocity.velocitySettings.now = () => base + offset;
    for (let i = 0; i < cap; i++) {
      const r = await quote({
        buyer: wallet(60_000 + i),
        email: `e${i}@throwaway.example`,
        ip: `198.51.100.${120 + i}`,
      });
      expect(r.status).toBe(201);
    }
    const full = await quote({ buyer: wallet(60_050), email: 'full@buyer.example', ip: '192.0.2.39' });
    offset = 31 * MIN; // the invoices (mock TTL 30 min) have expired
    const at31 = await quote({ buyer: wallet(60_100), email: 'real31@buyer.example', ip: '192.0.2.40' });
    const retry = Number(full.headers.get('retry-after'));
    console.log(
      `[r3-money-02] cap ${cap} full: ${full.status} retry-after ${retry} s; at +31 min ${at31.status}`,
    );
    expect(full.status).toBe(503);
    expect(retry).toBeLessThanOrEqual(30 * 60); // 5f6b967: 3600 (one hour from build)
    expect(retry).toBeGreaterThan(29 * 60);
    expect(at31.status).toBe(201); // 5f6b967: 503 until +60 min
  });

  test('PoC: one network gets its own 429 at its share; the 503 for everyone needs many networks', async () => {
    const cap = 10;
    velocity.velocitySettings.limits = () => ({ ...savedVel.limits(), unpaidPerHour: cap }) as never;
    const share = velocity.shareOf?.(cap, Number(cfg.UNPAID_SHARE_NET_PCT)) ?? cap;
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++)
      statuses.push(
        (await quote({ buyer: wallet(61_000 + i), email: `n${i}@x.example`, ip: '203.0.113.70' })).status,
      );
    const other = await quote({ buyer: wallet(61_100), email: 'other@x.example', ip: '203.0.113.71' });
    console.log(
      `[r3-money-02] cap ${cap}, network share ${share}: one network ${JSON.stringify(statuses)}; another ${other.status}`,
    );
    expect(statuses.filter((s) => s === 201).length).toBe(share); // 5f6b967: 4
    expect(statuses.filter((s) => s === 429).length).toBe(4 - share);
    expect(other.status).toBe(201);
  });

  test('PoC: self-serve org creation is limited per network per day (429 with Retry-After)', async () => {
    const limit = Number(cfg.ORG_CREATE_PER_IP_DAY ?? 1_000);
    const made: string[] = [];
    let refused: { status: number; retry: string | null } | null = null;
    for (let i = 0; i <= Math.min(limit, 20); i++) {
      try {
        await newOrg(`Throwaway ${i}`, { ip: '198.51.100.250', keepOrgCreate: true } as never);
        made.push('ok');
      } catch (e) {
        refused = { status: Number(/org create (\d+)/.exec((e as Error).message)?.[1]), retry: null };
        break;
      }
    }
    const r = await call('POST', '/v1/orgs', { ip: '198.51.100.250', body: { name: 'x' } });
    console.log(
      `[r3-money-02] orgs from one network: ${made.length} created, then ${refused?.status}; next POST ${r.status} retry-after ${r.headers.get('retry-after')}`,
    );
    expect(made.length).toBe(limit); // 5f6b967: 21 (no limit)
    expect(refused?.status).toBe(429);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  test('control: an org with no landed payment can order at most its new-org share at once, told why', async () => {
    const o = await newOrg('New Co', { ip: '192.0.2.80' });
    const rows =
      (velocity.shareOf?.(config.UNPAID_ORDERS_PER_HOUR_ORG, Number(cfg.UNPAID_SHARE_NEW_ORG_PCT)) ?? 20) + 1;
    const pay = await batchPay(o, {
      buyer: wallet(62_000),
      emails: Array.from({ length: rows }, (_, i) => `row${i}@new.example`),
      ip: '192.0.2.80',
    });
    console.log(`[r3-money-02] new org batch of ${rows}: ${pay.status} ${pay.body.error?.message ?? ''}`);
    expect([400, 422, 429]).toContain(pay.status);
  });
});

describe('r3-money-03: an order never expires unread without a final search over its whole life', () => {
  const setup = async () => {
    const buyer = wallet(60_000);
    const r = await quote({ buyer, email: 'paid@buyer.example', ip: '198.51.100.70' });
    expect(r.status).toBe(201);
    const id = r.body.orderId as string;
    const [row] = await getDb().select().from(orders).where(eq(orders.id, id));
    if (!row) throw new Error('order not stored');
    await clearKeys('provider:*');
    return { buyer, id, row };
  };
  const budget = () =>
    ph.providerBudget?.() ?? {
      perMin: config.PROVIDER_RATE_PER_MIN,
      fulfilReserve: config.PROVIDER_FULFIL_RESERVE_PER_MIN,
      laneCaps: { expiry: config.PROVIDER_EXPIRY_PER_MIN },
    };

  test('PoC: public load cannot take the expiry floor: the paid invoice is read and the order is not expired', async () => {
    const { id, row } = await setup();
    const b = budget();
    let pub = 0;
    for (let i = 0; i < 40; i++)
      if (await upstreamLib.takePermit(upstreamLib.laneWindows('provider', 'public', b))) pub++;
    let reads = 0;
    orderDeps.provider = () => ({
      ...mockProvider,
      invoiceState: async () => {
        reads++;
        if (
          !(await upstreamLib.takePermit(upstreamLib.laneWindows('provider', upstreamLib.currentLane(), b)))
        )
          throw new ProviderError('not_sent', 'rate');
        return 'paid';
      },
    });
    orderDeps.logs = () => ({ getBlockNumber: async () => 100n, getLogs: async () => [] }) as never;
    orderDeps.now = () =>
      row.invoiceExpiresAt.getTime() + (config.PROVIDER_EXPIRY_NO_READ_GRACE_SEC + 1) * 1000;
    const status = await upstreamLib.runInLane('fulfil', () => advanceOrder(id));
    console.log(
      `[r3-money-03] public permits ${pub}; expiry read (${reads}) after public load: order -> ${status}`,
    );
    expect(pub).toBe(
      config.PROVIDER_RATE_PER_MIN -
        config.PROVIDER_FULFIL_RESERVE_PER_MIN -
        Number(cfg.PROVIDER_EXPIRY_FLOOR_PER_MIN ?? 0),
    );
    expect(status).not.toBe('expired'); // 5f6b967: expired (unread, terminal)
    expect((await getOrder(id))?.status).toBe('built'); // the read said paid: inside the tail it waits, then review
  });

  test('PoC: with no permit, the final search over the whole life finds a payment older than the scan window', async () => {
    const { buyer, id, row } = await setup();
    orderDeps.provider = () => ({
      ...mockProvider,
      invoiceState: async () => {
        throw new ProviderError('not_sent', 'rate');
      },
    });
    const pay = await paymentFor(id, buyer);
    const head = 100_000n;
    const paidAt = head - BigInt(orderSettings.scanBlocks()) - 5_000n; // older than the usual window
    const ranges: bigint[] = [];
    orderDeps.logs = () =>
      ({
        getBlockNumber: async () => head,
        getLogs: async (q: { fromBlock: bigint; address: unknown }) => {
          ranges.push(head - q.fromBlock);
          if (q.fromBlock > paidAt) return [];
          return pay.logs.filter((l) =>
            Array.isArray(q.address)
              ? (q.address as string[]).map((a) => a.toLowerCase()).includes(l.address.toLowerCase())
              : String(q.address).toLowerCase() === l.address.toLowerCase(),
          );
        },
      }) as never;
    orderDeps.receipts = pay.receipts;
    orderDeps.relayStatus = async () => 'pending';
    orderDeps.alert = async () => false;
    orderDeps.now = () =>
      row.invoiceExpiresAt.getTime() + (config.PROVIDER_EXPIRY_NO_READ_GRACE_SEC + 1) * 1000;
    const status = await upstreamLib.runInLane('fulfil', () => advanceOrder(id));
    console.log(
      `[r3-money-03] no permit, payment ${head - paidAt} blocks back; log ranges searched ${JSON.stringify(ranges.map(String))}: order -> ${status}`,
    );
    const after = await getOrder(id);
    console.log(`[r3-money-03] after the final search: ${after?.status} ${after?.reviewReason ?? ''}`);
    // found: the payment came after the invoice expiry, so the owner checks it (never expired, never lost)
    expect(status).toBe('review'); // 5f6b967: expired
    expect(after?.reviewReason).toBe('landed_after_expiry');
  });

  test('control: with no permit and nothing on chain over the whole life, the order expires after the grace', async () => {
    const { id, row } = await setup();
    orderDeps.provider = () => ({
      ...mockProvider,
      invoiceState: async () => {
        throw new ProviderError('not_sent', 'rate');
      },
    });
    orderDeps.logs = () => ({ getBlockNumber: async () => 100_000n, getLogs: async () => [] }) as never;
    orderDeps.now = () =>
      row.invoiceExpiresAt.getTime() + (config.PROVIDER_EXPIRY_NO_READ_GRACE_SEC + 1) * 1000;
    expect(await upstreamLib.runInLane('fulfil', () => advanceOrder(id))).toBe('expired');
  });

  test('PoC: with no permit and the chain unreadable, the order is never expired', async () => {
    const { id, row } = await setup();
    orderDeps.provider = () => ({
      ...mockProvider,
      invoiceState: async () => {
        throw new ProviderError('not_sent', 'rate');
      },
    });
    let n = 0;
    orderDeps.logs = () =>
      ({
        getBlockNumber: async () => 100_000n,
        // the usual window reads fine; the long final search fails
        getLogs: async (q: { fromBlock: bigint }) => {
          n++;
          if (100_000n - q.fromBlock > BigInt(orderSettings.scanBlocks())) throw new Error('range too large');
          return [];
        },
      }) as never;
    orderDeps.now = () =>
      row.invoiceExpiresAt.getTime() + (config.PROVIDER_EXPIRY_NO_READ_GRACE_SEC + 1) * 1000;
    const status = await upstreamLib.runInLane('fulfil', () => advanceOrder(id));
    console.log(`[r3-money-03] final search failed (${n} log reads): order -> ${status}`);
    expect(status).not.toBe('expired'); // 5f6b967: expired
    // and the owner can still attach a payment to it
    let attach = 'ok';
    try {
      await attachPayment(id, { txHashes: [keccak256(toHex('x'))], reason: 'buyer paid' });
    } catch (e) {
      attach = (e as Error).message;
    }
    expect(attach).not.toContain('only a built or review order');
  });
});

describe('r3-money-04/09: quote holds on a wallet are bounded per day, whoever quotes', () => {
  test('PoC: strangers re-filling a wallet with quotes hold it at most the daily budget, then its own quote passes', async () => {
    // driven through the reservation itself with one moving clock (the mock Provider's invoices use the real clock)
    const victim = wallet(70_000);
    const base = Date.now();
    let now = base;
    velocity.velocitySettings.now = () => now;
    const budgetMin = Number(cfg.VELOCITY_WALLET_HOLD_BUDGET_MIN ?? 0);
    const rounds: { at: number; strangers: number; own: string }[] = [];
    let n = 0;
    const tryQuote = async (ip: string, email: string) => {
      try {
        const hold = await velocity.reserveCards({
          buyer: victim,
          ip,
          cards: [{ micros: 20_000_000n, email }],
        });
        n++;
        await hold.commit([`ord_r4_${n}`], [now + 30 * MIN]);
        return 'built';
      } catch (e) {
        if (e instanceof velocity.VelocityRefused)
          return `429 retry ${(e as { retryAfterSec?: number }).retryAfterSec}`;
        throw e;
      }
    };
    // every 31 minutes (each invoice lives 30) the strangers fill the wallet again, from fresh networks and emails
    for (let round = 0; round < 4; round++) {
      now = base + round * 31 * MIN;
      let built = 0;
      for (let i = 0; i < config.VELOCITY_CARDS_PER_DAY; i++)
        if ((await tryQuote(`192.0.${2 + round}.${10 + i}`, `j${round}-${i}@stranger.example`)) === 'built')
          built++;
      rounds.push({
        at: round * 31,
        strangers: built,
        own: await tryQuote('203.0.113.90', `me${round}@victim.example`),
      });
    }
    const used = (await v.holdBudgetUsed?.(victim, now)) ?? null;
    console.log(
      `[r3-money-04] strangers re-fill the wallet every 31 min: ${JSON.stringify(rounds)}; held ${used === null ? 'n/a' : Math.round(used / MIN)} min of a ${budgetMin} min budget`,
    );
    const blocked = rounds.filter((r) => r.own !== 'built');
    // held while the budget lasts (30 min invoices: two rounds), with an honest Retry-After
    expect(blocked.length).toBeLessThanOrEqual(Math.ceil(budgetMin / 30));
    for (const r of blocked) expect(Number(r.own.split(' ').at(-1))).toBeLessThanOrEqual(30 * 60);
    expect(rounds.at(-1)?.own).toBe('built'); // 5f6b967: refused in every round, all day
    expect(used).toBeLessThanOrEqual(budgetMin * MIN);
  });

  test('PoC: a refused quote carries an honest Retry-After (when the counted holds really leave)', async () => {
    velocity.velocitySettings.limits = () =>
      ({ ...savedVel.limits(), email: { cards: 1, usd: 10_000n * 1_000_000n } }) as never;
    const a = await quote({ buyer: wallet(71_000), email: 'one@x.example', ip: '192.0.2.150' });
    const b = await quote({ buyer: wallet(71_001), email: 'one@x.example', ip: '192.0.2.151' });
    console.log(
      `[r3-money-04] email window: ${a.status}, then ${b.status} retry-after ${b.headers.get('retry-after')}`,
    );
    expect(a.status).toBe(201);
    expect(b.status).toBe(429);
    // audit LIM-01: an unpaid card holds the email window only until its invoice expires (30 min), so the honest
    // answer is that expiry, not a day (5f6b967: no Retry-After; 9cc5830: a day)
    const retry = Number(b.headers.get('retry-after'));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(30 * 60);
  });
});

describe('r3-money-05: the catalog is cheap to ask for', () => {
  test('PoC: a failing Provider catalog is called once for many requests, and one network is rate limited', async () => {
    const provider = getProvider();
    const real = provider.catalog;
    let calls = 0;
    provider.catalog = async () => {
      calls++;
      throw new ProviderError('rejected', 'unavailable');
    };
    try {
      // biome-ignore lint/suspicious/noExplicitAny: the failure cache only exists after the fix
      const routes = (await import('../checkout/routes')) as any;
      routes.catalogCache?.clear();
      const res = [];
      for (let i = 0; i < 10; i++)
        res.push((await call('GET', '/v1/catalog', { ip: '198.51.100.33' })).status);
      const per = Number(cfg.CATALOG_RATE_PER_IP_MIN ?? 1_000);
      let limited = 0;
      for (let i = 0; i < Math.min(per, 200); i++)
        if ((await call('GET', '/v1/catalog', { ip: '198.51.100.34' })).status === 429) limited++;
      console.log(
        `[r3-money-05] 10 GETs with the Provider down: ${JSON.stringify(res)}, Provider calls ${calls}; ${Math.min(per, 200)} more from one network: ${limited} limited`,
      );
      expect(calls).toBe(1); // 5f6b967: 10 + every later request
      expect(res.every((s) => s >= 500)).toBe(true);
      expect(limited).toBe(0);
      expect((await call('GET', '/v1/catalog', { ip: '198.51.100.34' })).status).toBe(429); // 5f6b967: no limit
    } finally {
      provider.catalog = real;
      // biome-ignore lint/suspicious/noExplicitAny: the failure cache only exists after the fix
      ((await import('../checkout/routes')) as any).catalogCache?.clear();
      await clearKeys('rl:*');
    }
  });
});

describe('r3 side observation: an ETH fee inside a batched wallet call never matches', () => {
  test('PoC: an ETH quote for a batched (atomic) wallet call is refused with a clear message', async () => {
    const r = await call('POST', '/v1/checkout/quote', {
      ip: '198.51.100.44',
      body: {
        buyer: wallet(80_000),
        productId: 'visa-us-virtual',
        amountUsd: '20',
        recipientEmail: 'eth@x.example',
        payWith: 'ETH',
        atomic: true,
      },
    });
    console.log(`[r3 ETH batch] ${r.status} ${r.body.error?.message ?? ''}`);
    expect(r.status).toBe(400); // 5f6b967: 201, and the order never lands
    expect(String(r.body.error?.message)).toContain('ETH');
  });

  test('control: the matcher finds an ETH fee only as its own top-level transaction to the fee Safe', () => {
    const payer = wallet(80_001) as Hex;
    const depository = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
    const id = keccak256(toHex('eth-rid'));
    const tx = keccak256(toHex('eth-batch'));
    const nativeAbi = parseAbi(['event RelayNativeDeposit(address from, uint256 amount, bytes32 id)']);
    const deposit = log(
      depository,
      encodeEventTopics({ abi: nativeAbi, eventName: 'RelayNativeDeposit' }) as Hex[],
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
        [payer, 10n ** 15n, id],
      ),
      0,
      tx,
    );
    const expectEth = {
      chainId: 4663,
      payer,
      asset: 'ETH' as const,
      usdg: config.USDG_ADDRESS,
      rows: [{ orderId: 'ord_e', depositId: id, depository, amount: 10n ** 15n }],
      fee: { amount: 10n ** 13n, to: FEE_SAFE },
      contract: null,
      allowedDepositories: [depository],
    };
    // one EIP-7702 batch: tx.to is the payer's own account and the fee is an internal call
    const batched: Sent[] = [
      {
        hash: tx,
        tx: { from: payer, to: payer, value: 0n, input: '0x34fcd5be', chainId: 4663 } as never,
        receipt: { status: 'success', logs: [deposit], blockNumber: 10n } as never,
      },
    ];
    const m = matchPayment(batched, expectEth as never, () => false);
    expect(m.ok).toBe(false);
  });
});

// ---------- helpers ----------

const USDG = config.USDG_ADDRESS.toLowerCase() as Hex;
const depositAbi = parseAbi([
  'event RelayErc20Deposit(address from, address token, uint256 amount, bytes32 id)',
]);
function log(address: string, topics: Hex[], data: Hex, i: number, tx: Hex): Log<bigint, number, false> {
  return {
    address: address as Hex,
    topics: topics as [Hex, ...Hex[]],
    data,
    blockHash: keccak256(toHex('block')),
    blockNumber: 10n,
    logIndex: i,
    transactionHash: tx,
    transactionIndex: 0,
    removed: false,
  };
}

function paymentLogs(p: {
  funder: Hex;
  depositor: Hex;
  depository: string;
  amount: bigint;
  fee: bigint;
  id: Hex;
  tx: Hex;
}): Log<bigint, number, false>[] {
  const transfer = (to: string, value: bigint, i: number) =>
    log(
      USDG,
      encodeEventTopics({
        abi: erc20Abi,
        eventName: 'Transfer',
        args: { from: p.funder, to: to as Hex },
      }) as Hex[],
      encodeAbiParameters([{ type: 'uint256' }], [value]),
      i,
      p.tx,
    );
  return [
    transfer(p.depository, p.amount, 0),
    log(
      p.depository,
      encodeEventTopics({ abi: depositAbi, eventName: 'RelayErc20Deposit' }) as Hex[],
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
        [p.depositor, USDG, p.amount, p.id],
      ),
      1,
      p.tx,
    ),
    transfer(FEE_SAFE, p.fee, 2),
  ];
}

/** The order's payment on a fake chain: the buyer funds the deposit and the fee; `sender`/`to` are the transaction's. */
async function paymentFor(orderId: string, buyer: string, sender = buyer, to = buyer) {
  const op = await getOpenBuiltOp(orderId);
  const order = await getOrder(orderId);
  if (!op || !order) throw new Error('no built order');
  const tx = keccak256(toHex(`pay-${orderId}`));
  const logs = paymentLogs({
    funder: buyer as Hex,
    depositor: buyer as Hex,
    depository: op.depository,
    amount: op.amountIn,
    fee: op.feeAmount,
    id: order.relayRequestId as Hex,
    tx,
  });
  const receipts = () => ({
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash.toLowerCase() !== tx.toLowerCase()) throw new Error('TransactionReceiptNotFoundError');
      return { status: 'success', logs, blockNumber: 10n } as never;
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      if (hash.toLowerCase() !== tx.toLowerCase()) throw new Error('TransactionNotFoundError');
      return { from: sender, to, value: 0n, input: '0x', chainId: orderSettings.chainId() } as never;
    },
  });
  return { tx, logs, receipts };
}

/** Reports the payment's hash and runs the worker once. */
async function landWith(
  orderId: string,
  p: { buyer: string; sender: string; to: string },
): Promise<string | null> {
  const pay = await paymentFor(orderId, p.buyer, p.sender, p.to);
  orderDeps.receipts = pay.receipts as never;
  orderDeps.logs = () => ({ getBlockNumber: async () => 100n, getLogs: async () => [] }) as never;
  orderDeps.relayStatus = async () => 'pending';
  orderDeps.alert = async () => false;
  await submitTx(orderId, pay.tx);
  const status = await advanceOrder(orderId);
  Object.assign(orderDeps, savedDeps);
  return status;
}

void app;

// Seeded property test for payment attribution (security review r1b-money-01..03 and -08).
//
// A world of single orders on every pay path (USDG atomic batch, USDG deposit + fee sent apart, ETH, KestrelCheckout
// payWithPermit) and one bulk batch is driven by a biased adversarial generator: honest payments and reports, junk
// hints, hashes reused from other orders and the batch, stranger transactions with the wrong depositor, amount or id,
// duplicate submits, clock jumps and sweeps. After every step the invariants below are checked against the database
// and the chain. fast-check prints the seed and the failing step list on failure; replay with PROPERTY_SEED=<seed>.
//
//   I1  no (chain, tx, log) is claimed twice, and every claim names a real log of the right shape
//   I2  every order past built that landed has its own deposit claim and a fee claim (a batch row: the batch's)
//   I3  strangers never move an outcome: no claim rests on a stranger's transaction, an order nobody paid never
//       lands, and (checked at the end of every run) every order its buyer paid lands on that payment
//   I4  a refund is offered only with a proven deposit, and never for more than the chain proves
//
// Audit MON-01 (M-1) extension: strangers also fund deposits that NAME the buyer as depositor (USDG and ETH), forge
// a buyer Transfer from a token that is not USDG, and pay through a proxy contract; the buyer's own standalone fee
// transfers are on chain for them to pair with (the twoTx and ETH paths) and are reused as hints. A buyer that pays
// through a bundler (a smart account: tx.from is not the buyer, the USDG moves from the buyer) must still land.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import fc from 'fast-check';
import { encodeFunctionData, erc20Abi, type Hex, keccak256, parseAbi, toHex } from 'viem';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { batches, type OrderStatus, orgs, paymentClaims } from '../../db/schema';
import { closeRedis, getRedis } from '../../lib/redis';
import { submitBatchPayment } from '../batches/service';
import { hashOrder, orderIdBytes32 } from '../checkout/contract';
import { batchHash, type CheckoutOrder } from '../checkout/service';
import { mockProvider } from '../provider/mock';
import { reconcileDeps, runReconcile } from '../settlement/reconcile';
import { advanceOrder, orderDeps, orderSettings } from './advance';
import { attachPayment, refundEvidence } from './owner';
import { RefundRefused, refundPlan } from './refund';
import { getOrder, insertBatchOrder, recordBuiltOrder, submitTx } from './repository';
import { FakeChain, logs } from './testchain';
import { closeOrdersQueue } from './worker';

const USDG = config.USDG_ADDRESS.toLowerCase() as `0x${string}`;
const DEPOSITORY = config.RELAY_ALLOWED_TARGETS[0]?.toLowerCase() as `0x${string}`;
const FEE_SAFE = '0x00000000000000000000000000000000000fee05' as const;
const CHECKOUT = '0x00000000000000000000000000000000c0ffee01' as const;
const BUYER = '0x1111111111111111111111111111111111111111' as const;
const STRANGER = '0x9999999999999999999999999999999999999999' as const;
/** A contract a stranger controls that funds deposits on the buyer's behalf (MON-01 "proxy payer"). */
const PROXY = '0x7777777777777777777777777777777777777777' as const;
/** A shared bundler that sends a smart-account buyer's transactions (honest). */
const BUNDLER = '0x4337433743374337433743374337433743374337' as const;
/** A fake token contract emitting Transfer logs that name the buyer. */
const FAKE_TOKEN = '0x6666666666666666666666666666666666666666' as const;
const AMOUNT = 52_330_000n;
const FEE = 750_000n;
const WEI = 17_443_333_333_333_333n;
const WEI_FEE = 250_000_000_000_000n;
const ROWS = 3;
const hash32 = (s: string) => keccak256(toHex(s));
const depositAbi = parseAbi([
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
  'function depositNative(address depositor, bytes32 id)',
]);
const planOpts = { usdg: USDG, chainId: 4663, safe: FEE_SAFE, nonce: 1n };
const LANDED: OrderStatus[] = ['landed', 'bridged', 'paid', 'fulfilled'];

type Path = 'atomic' | 'twoTx' | 'eth' | 'contract' | 'bundled';
type Single = {
  id: string;
  path: Path;
  depositId: Hex;
  lockedUntil: number;
  expiresAt: number;
  /** The buyer's own payment transactions, once paid. */
  paid: Hex[];
};
type World = {
  chain: FakeChain;
  singles: Single[];
  batch: {
    id: string;
    orgId: string;
    rows: { id: string; depositId: Hex }[];
    paid: Hex[];
    expiresAt: number;
  };
  /** Every transaction a stranger sent. */
  strangerTxs: Set<string>;
  /** Every hash ever mined, for reuse as hints. */
  known: Hex[];
  now: number;
  steps: number;
};

const stats = {
  runs: 0,
  steps: 0,
  landed: 0,
  attached: 0,
  claims: 0,
  refundsChecked: 0,
  /** MON-01 forgeries sent: stranger-funded deposits naming the buyer, proxy-funded ones, fake-token funding. */
  namedDeposits: 0,
  seeds: [] as number[],
};

// ---------- world ----------

async function newSingle(w: World, path: Path, n: number): Promise<Single> {
  const id = `ord_${keccak256(toHex(`${w.chain.block}:${n}:${Math.random()}`)).slice(2, 34)}`;
  const invoice = await mockProvider.createInvoice({
    productId: 'visa-us-virtual',
    amountMicros: 50_000_000n,
    recipientEmail: 'someone@example.com',
    idemKey: id,
  });
  const depositId = hash32(`dep:${id}`);
  const eth = path === 'eth';
  const calls = eth
    ? [
        {
          to: DEPOSITORY,
          data: encodeFunctionData({
            abi: depositAbi,
            functionName: 'depositNative',
            args: [BUYER, depositId],
          }),
          value: WEI,
        },
        { to: FEE_SAFE, data: '0x' as Hex, value: WEI_FEE },
      ]
    : [
        {
          to: USDG,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [DEPOSITORY, AMOUNT] }),
          value: 0n,
        },
        {
          to: DEPOSITORY,
          data: encodeFunctionData({
            abi: depositAbi,
            functionName: 'depositErc20',
            args: [BUYER, USDG, AMOUNT, depositId],
          }),
          value: 0n,
        },
        {
          to: USDG,
          data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [FEE_SAFE, FEE] }),
          value: 0n,
        },
      ];
  const expiresAt = w.now + 30 * 60_000;
  // whole seconds: the contract order hash carries the lock as a uint deadline
  const lockedUntil = Math.floor((expiresAt - 600_000) / 1000) * 1000;
  const totalMicros = AMOUNT + FEE;
  const order = {
    orderId: id,
    status: 'built',
    buyer: BUYER,
    productId: 'visa-us-virtual',
    amountMicros: '50000000',
    recipientEmailHash: hash32('someone@example.com'),
    invoiceId: invoice.invoiceId,
    invoiceExpiresAt: expiresAt,
    payWith: eth ? 'ETH' : 'USDG',
    ...(eth ? { ethUsdPrice8: '300000000000' } : {}),
    total: (eth ? WEI + WEI_FEE : totalMicros).toString(),
    relayRequestId: hash32(`req:${id}`),
    amountIn: (eth ? WEI : AMOUNT).toString(),
    providerFeeMicros: '2250000',
    relayFeeMicros: '80000',
    kestrelFeeMicros: FEE.toString(),
    totalMicros: totalMicros.toString(),
    maxTotalMicros: (totalMicros + 2_000_000n).toString(),
    lockedUntil,
    batchHash: batchHash(calls),
    calls: calls.map((c) => ({ to: c.to, data: c.data, value: c.value.toString() })),
    createdAt: w.now,
  } as CheckoutOrder;
  await recordBuiltOrder(order);
  return { id, path, depositId, lockedUntil, expiresAt, paid: [] };
}

async function newBatch(w: World): Promise<World['batch']> {
  const tag = keccak256(toHex(`batch:${w.chain.block}:${Math.random()}`)).slice(2, 34);
  const orgId = `org_${tag}`;
  const id = `bat_${tag}`;
  await getDb().insert(orgs).values({ id: orgId, name: 'prop' });
  const payHash = hash32(`pay:${id}`);
  await getDb()
    .insert(batches)
    .values({
      id,
      orgId,
      csvHash: hash32(`csv:${id}`),
      rows: ROWS,
      ok: ROWS,
      status: 'awaiting_payment',
      payer: BUYER,
      payHash,
      payCalls: [],
      payTotal: (AMOUNT + FEE) * BigInt(ROWS),
      payFee: FEE * BigInt(ROWS),
    });
  const rows: { id: string; depositId: Hex }[] = [];
  const expiresAt = w.now + 30 * 60_000;
  for (let i = 0; i < ROWS; i++) {
    const orderId = `ord_${keccak256(toHex(`${id}:${i}`)).slice(2, 34)}`;
    const depositId = hash32(`dep:${orderId}`);
    const invoice = await mockProvider.createInvoice({
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      recipientEmail: 'someone@example.com',
      idemKey: orderId,
    });
    await insertBatchOrder(getDb(), {
      orderId,
      batchId: id,
      payer: BUYER,
      productId: 'visa-us-virtual',
      amountMicros: 50_000_000n,
      providerFeeMicros: 2_250_000n,
      relayFeeMicros: 80_000n,
      kestrelFeeMicros: FEE,
      amountIn: AMOUNT,
      maxTotalMicros: AMOUNT + FEE + 2_000_000n,
      relayRequestId: hash32(`req:${orderId}`),
      invoiceId: invoice.invoiceId,
      invoiceExpiresAt: new Date(expiresAt),
      lockedUntil: new Date(expiresAt - 600_000),
      recipientEmailHash: hash32('someone@example.com'),
      batchHash: payHash,
      deposit: {
        to: DEPOSITORY,
        data: encodeFunctionData({
          abi: depositAbi,
          functionName: 'depositErc20',
          args: [BUYER, USDG, AMOUNT, depositId],
        }),
        value: '0',
      },
      feeSafe: FEE_SAFE,
      createdAt: new Date(w.now),
    });
    rows.push({ id: orderId, depositId });
  }
  return { id, orgId, rows, paid: [], expiresAt };
}

const send = (w: World, t: Parameters<FakeChain['send']>[0]): Hex => {
  const h = w.chain.send(t);
  w.known.push(h);
  if (t.from.toLowerCase() === STRANGER || t.from.toLowerCase() === PROXY) w.strangerTxs.add(h);
  return h;
};

/** The buyer pays order s exactly as its path does. Returns the hashes to report. */
function honestPay(w: World, s: Single): Hex[] {
  if (s.path === 'atomic')
    return [
      send(w, {
        from: BUYER,
        to: BUYER,
        logs: [
          logs.transfer(USDG, BUYER, DEPOSITORY, AMOUNT),
          logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT, s.depositId),
          logs.transfer(USDG, BUYER, FEE_SAFE, FEE),
        ],
      }),
    ];
  if (s.path === 'twoTx')
    return [
      send(w, {
        from: BUYER,
        to: DEPOSITORY,
        logs: [
          logs.transfer(USDG, BUYER, DEPOSITORY, AMOUNT),
          logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT, s.depositId),
        ],
      }),
      send(w, { from: BUYER, to: USDG, logs: [logs.transfer(USDG, BUYER, FEE_SAFE, FEE)] }),
    ];
  if (s.path === 'bundled')
    // a smart account: the bundler sends it, the buyer's own USDG moves (deposit and fee in one user operation)
    return [
      send(w, {
        from: BUNDLER,
        to: BUNDLER,
        logs: [
          logs.transfer(USDG, BUYER, DEPOSITORY, AMOUNT),
          logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT, s.depositId),
          logs.transfer(USDG, BUYER, FEE_SAFE, FEE),
        ],
      }),
    ];
  if (s.path === 'eth')
    return [
      send(w, {
        from: BUYER,
        to: DEPOSITORY,
        value: WEI,
        logs: [logs.nativeDeposit(DEPOSITORY, BUYER, WEI, s.depositId)],
      }),
      send(w, { from: BUYER, to: FEE_SAFE, value: WEI_FEE }),
    ];
  const orderHash = hashOrder({
    orderId: orderIdBytes32(s.id),
    relayRequestId: s.depositId,
    payer: BUYER,
    depository: DEPOSITORY,
    depositAmount: AMOUNT,
    feeAmount: FEE,
    feeSafe: FEE_SAFE,
    deadline: BigInt(Math.floor(s.lockedUntil / 1000)),
  });
  return [
    send(w, {
      from: BUYER,
      to: CHECKOUT,
      logs: [
        logs.transfer(USDG, BUYER, CHECKOUT, AMOUNT + FEE),
        logs.transfer(USDG, CHECKOUT, DEPOSITORY, AMOUNT),
        logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT, s.depositId),
        logs.transfer(USDG, CHECKOUT, FEE_SAFE, FEE),
        logs.checkoutReceipt(CHECKOUT, {
          orderHash,
          relayRequestId: s.depositId,
          payer: BUYER,
          amountIn: AMOUNT,
          fee: FEE,
        }),
      ],
    }),
  ];
}

function honestBatchPay(w: World): Hex {
  const b = w.batch;
  return send(w, {
    from: BUYER,
    to: BUYER,
    logs: [
      ...b.rows.flatMap((r) => [
        logs.transfer(USDG, BUYER, DEPOSITORY, AMOUNT),
        logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT, r.depositId),
      ]),
      logs.transfer(USDG, BUYER, FEE_SAFE, FEE * BigInt(ROWS)),
    ],
  });
}

/** A stranger's forgery aimed at order (or batch row) id: everything about it is wrong in one way. */
function strangerTx(w: World, depositId: Hex, how: number): Hex {
  if (how % 10 >= 6) stats.namedDeposits += 1;
  switch (how % 10) {
    case 6: // MON-01: the stranger's own USDG funds a deposit that names the BUYER as depositor (no fee)
      return send(w, {
        from: STRANGER,
        to: DEPOSITORY,
        logs: [
          logs.transfer(USDG, STRANGER, DEPOSITORY, AMOUNT),
          logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT, depositId),
        ],
      });
    case 7: // MON-01 (ETH): the stranger's ETH funds a native deposit that names the buyer
      return send(w, {
        from: STRANGER,
        to: DEPOSITORY,
        value: WEI,
        logs: [logs.nativeDeposit(DEPOSITORY, BUYER, WEI, depositId)],
      });
    case 8: // MON-01: a fake token emits Transfer(buyer -> depository) next to the stranger-funded deposit
      return send(w, {
        from: STRANGER,
        to: DEPOSITORY,
        logs: [
          logs.transfer(FAKE_TOKEN, BUYER, DEPOSITORY, AMOUNT),
          logs.transfer(USDG, STRANGER, DEPOSITORY, AMOUNT),
          logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT, depositId),
        ],
      });
    case 9: // MON-01 proxy payer: a stranger's contract funds a deposit naming the buyer, sent through it
      return send(w, {
        from: PROXY,
        to: DEPOSITORY,
        logs: [
          logs.transfer(USDG, PROXY, DEPOSITORY, AMOUNT),
          logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT, depositId),
        ],
      });
    case 0: // the order's id, but deposited by the stranger
      return send(w, {
        from: STRANGER,
        to: DEPOSITORY,
        logs: [
          logs.deposit(DEPOSITORY, STRANGER, USDG, AMOUNT, depositId),
          logs.transfer(USDG, STRANGER, FEE_SAFE, FEE),
        ],
      });
    case 1: // the order's id with the buyer as depositor field, but one micro short
      return send(w, {
        from: STRANGER,
        to: DEPOSITORY,
        logs: [logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT - 1n, depositId)],
      });
    case 2: // the right amount from the buyer field, someone else's id
      return send(w, {
        from: STRANGER,
        to: DEPOSITORY,
        logs: [logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT, hash32(`other:${depositId}:${w.steps}`))],
      });
    case 3: // a deposit event from a contract that is not the depository
      return send(w, {
        from: STRANGER,
        to: STRANGER,
        logs: [logs.deposit(STRANGER, BUYER, USDG, AMOUNT, depositId)],
      });
    case 4: // only a fee transfer, from the stranger
      return send(w, { from: STRANGER, to: USDG, logs: [logs.transfer(USDG, STRANGER, FEE_SAFE, FEE)] });
    default: // a reverted copy of an honest payment shape
      return send(w, {
        from: STRANGER,
        to: DEPOSITORY,
        status: 'reverted',
        logs: [logs.deposit(DEPOSITORY, BUYER, USDG, AMOUNT, depositId)],
      });
  }
}

// ---------- actions ----------

type Act =
  | { k: 'pay'; i: number; report: boolean }
  | { k: 'report'; i: number }
  | { k: 'junk'; i: number; r: number }
  | { k: 'reuse'; i: number; r: number }
  | { k: 'forge'; i: number; how: number; hint: boolean }
  | { k: 'dup'; i: number }
  | { k: 'batchPay'; report: boolean }
  | { k: 'batchHint'; r: number }
  | { k: 'advance'; i: number }
  | { k: 'tick'; sec: number }
  | { k: 'sweep' }
  | { k: 'relay'; state: 'pending' | 'success' | 'refund' | 'failure' }
  | { k: 'logsDown'; down: boolean };

const SINGLES = 6; // index SINGLES..SINGLES+ROWS-1 address the batch rows
const anyTarget = fc.integer({ min: 0, max: SINGLES + ROWS - 1 });
const act: fc.Arbitrary<Act> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ k: fc.constant('pay' as const), i: anyTarget, report: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('report' as const), i: anyTarget }) },
  { weight: 6, arbitrary: fc.record({ k: fc.constant('junk' as const), i: anyTarget, r: fc.nat() }) },
  { weight: 6, arbitrary: fc.record({ k: fc.constant('reuse' as const), i: anyTarget, r: fc.nat() }) },
  {
    weight: 6,
    arbitrary: fc.record({
      k: fc.constant('forge' as const),
      i: anyTarget,
      how: fc.nat(),
      hint: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('dup' as const), i: anyTarget }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('batchPay' as const), report: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('batchHint' as const), r: fc.nat() }) },
  { weight: 8, arbitrary: fc.record({ k: fc.constant('advance' as const), i: anyTarget }) },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constant('tick' as const),
      sec: fc.oneof(fc.integer({ min: 1, max: 90 }), fc.integer({ min: 300, max: 1200 })),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ k: 'sweep' as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant('relay' as const),
      state: fc.constantFrom('pending' as const, 'success' as const, 'refund' as const, 'failure' as const),
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('logsDown' as const), down: fc.boolean() }) },
);

let relayState: 'pending' | 'success' | 'refund' | 'failure' = 'pending';

const targetOf = (w: World, i: number) =>
  i < SINGLES
    ? {
        orderId: (w.singles[i] as Single).id,
        depositId: (w.singles[i] as Single).depositId,
        single: w.singles[i],
      }
    : {
        orderId: (w.batch.rows[i - SINGLES] as { id: string }).id,
        depositId: (w.batch.rows[i - SINGLES] as { depositId: Hex }).depositId,
        single: undefined,
      };

/** Posting a hint as anyone: every well-formed hash is accepted (202), never an error. */
async function hint(w: World, i: number, hashes: Hex[]): Promise<void> {
  if (i >= SINGLES) {
    await submitBatchPayment(w.batch.orgId, w.batch.id, hashes.slice(0, 2));
    return;
  }
  await submitTx(targetOf(w, i).orderId, hashes.slice(0, 2));
}

const allIds = (w: World) => [...w.singles.map((s) => s.id), ...w.batch.rows.map((r) => r.id)];

async function step(w: World, a: Act): Promise<void> {
  w.steps += 1;
  switch (a.k) {
    case 'pay': {
      if (a.i >= SINGLES) return step(w, { k: 'batchPay', report: a.report });
      const s = w.singles[a.i] as Single;
      const row = await getOrder(s.id);
      // the honest buyer pays only a built order, well before its invoice expires, and once
      if (row?.status !== 'built' || s.paid.length || w.now > s.expiresAt - 120_000) return;
      s.paid = honestPay(w, s);
      if (a.report) await hint(w, a.i, s.paid);
      return;
    }
    case 'report': {
      if (a.i >= SINGLES) return w.batch.paid.length ? hint(w, a.i, w.batch.paid) : undefined;
      const s = w.singles[a.i] as Single;
      if (s.paid.length) await hint(w, a.i, s.paid);
      return;
    }
    case 'junk':
      return hint(w, a.i, [hash32(`junk:${w.steps}:${a.r}`)]);
    case 'reuse': {
      if (!w.known.length) return;
      return hint(w, a.i, [w.known[a.r % w.known.length] as Hex]);
    }
    case 'forge': {
      const t = targetOf(w, a.i);
      const h = strangerTx(w, t.depositId, a.how);
      if (a.hint) await hint(w, a.i, [h]);
      return;
    }
    case 'dup': {
      const s = a.i < SINGLES ? (w.singles[a.i] as Single).paid : w.batch.paid;
      if (s.length) {
        await hint(w, a.i, s);
        await hint(w, a.i, s);
      }
      return;
    }
    case 'batchPay': {
      const rows = await Promise.all(w.batch.rows.map((r) => getOrder(r.id)));
      if (
        w.batch.paid.length ||
        rows.some((r) => r?.status !== 'built') ||
        w.now > w.batch.expiresAt - 120_000
      )
        return;
      w.batch.paid = [honestBatchPay(w)];
      if (a.report) await hint(w, SINGLES, w.batch.paid);
      return;
    }
    case 'batchHint': {
      if (!w.known.length) return;
      return hint(w, SINGLES, [w.known[a.r % w.known.length] as Hex]);
    }
    case 'advance':
      await advanceOrder(targetOf(w, a.i).orderId);
      return;
    case 'tick':
      w.now += a.sec * 1000;
      return;
    case 'sweep':
      for (const id of allIds(w)) await advanceOrder(id);
      return;
    case 'relay':
      relayState = a.state;
      return;
    case 'logsDown':
      w.chain.logsDown = a.down;
      return;
  }
}

// ---------- invariants ----------

async function check(w: World): Promise<void> {
  const claims = await getDb().select().from(paymentClaims);
  // I1: one claim per log, each on a real log of the right shape
  const keys = claims.map((c) => `${c.chainId}:${c.txHash}:${c.logIndex}`);
  expect(new Set(keys).size).toBe(keys.length);
  for (const c of claims) {
    const m = w.chain.mined.get(c.txHash);
    expect(m?.receipt.status).toBe('success');
    if (c.logIndex >= 0) expect(m?.receipt.logs[c.logIndex]).toBeDefined();
    // I3: nothing a stranger (or its proxy) sent is ever credited; only the buyer's own or its bundler's
    expect(w.strangerTxs.has(c.txHash)).toBe(false);
    expect([BUYER, BUNDLER]).toContain(m?.tx.from as never);
  }
  // I2 and I3 per order
  const ids = allIds(w);
  const rows = await Promise.all(ids.map((id) => getOrder(id)));
  const batchFee = claims.filter((c) => c.kind === 'fee' && c.batchId === w.batch.id);
  expect(batchFee.length).toBeLessThanOrEqual(1);
  for (const row of rows) {
    if (!row) continue;
    const mine = claims.filter((c) => c.orderId === row.id);
    const deposits = mine.filter((c) => c.kind === 'deposit');
    const fees = mine.filter((c) => c.kind === 'fee');
    expect(deposits.length).toBeLessThanOrEqual(1);
    expect(fees.length).toBeLessThanOrEqual(1);
    const landed = LANDED.includes(row.status) || (row.status === 'review' && row.landedAt !== null);
    const single = w.singles.find((s) => s.id === row.id);
    const paidBy = single ? single.paid : w.batch.paid;
    if (landed) {
      expect(deposits.length).toBe(1);
      expect(row.batchId ? batchFee.length : fees.length).toBe(1);
      // its deposit claim is on its buyer's own payment
      expect(paidBy).toContain(deposits[0]?.txHash as Hex);
    }
    if (!paidBy.length) {
      expect(landed).toBe(false);
      expect(deposits.length).toBe(0);
    }
    // I4: refunds offered never exceed what the chain proves
    if (row.status === 'review') {
      stats.refundsChecked += 1;
      const ev = await refundEvidence(row.id);
      let amount: bigint | null = null;
      try {
        amount = BigInt(refundPlan(row, planOpts, ev).amountMicros);
      } catch (e) {
        if (!(e instanceof RefundRefused)) throw e;
      }
      if (!deposits.length) expect(amount).toBeNull();
      if (amount !== null) {
        const feeProven = row.batchId ? batchFee.length > 0 : fees.length > 0;
        expect(amount).toBeLessThanOrEqual(row.totalMicros - (feeProven ? 0n : row.kestrelFeeMicros));
      }
    }
  }
}

/** End of a run: the chain answers, time passes past the grace time; every honestly paid order must be on its payment. */
async function settle(w: World): Promise<void> {
  w.chain.logsDown = false;
  relayState = 'pending';
  // a minute later (a fresh hint budget) the honest buyer's wallet reports its own payments, as the site does
  w.now += 61_000;
  for (const [i, s] of w.singles.entries()) if (s.paid.length) await hint(w, i, s.paid);
  if (w.batch.paid.length) await hint(w, SINGLES, w.batch.paid);
  w.now += (config.PAYMENT_SCAN_GRACE_SEC + 5) * 1000;
  for (const id of allIds(w)) await advanceOrder(id);
  // an order whose deposit the worker saw but whose fee nobody reported in time went to review: the owner attaches
  // the buyer's payment with the same matcher
  for (const s of w.singles) {
    const row = await getOrder(s.id);
    if (row?.status === 'review' && row.reviewReason === 'deposit_without_fee') {
      await attachPayment(s.id, { txHashes: s.paid, reason: 'buyer sent the fee transaction hash' });
      stats.attached += 1;
    }
  }
  await check(w);
  const claims = await getDb().select().from(paymentClaims);
  for (const s of w.singles) {
    if (!s.paid.length) continue;
    const row = await getOrder(s.id);
    const dep = claims.find((c) => c.orderId === s.id && c.kind === 'deposit');
    expect({ id: s.id, path: s.path, status: row?.status, claimed: !!dep }).toMatchObject({ claimed: true });
    expect(s.paid).toContain(dep?.txHash as Hex);
    stats.landed += 1;
  }
  if (w.batch.paid.length)
    for (const r of w.batch.rows) {
      const dep = claims.find((c) => c.orderId === r.id && c.kind === 'deposit');
      expect(dep?.txHash).toBe(w.batch.paid[0]);
      stats.landed += 1;
    }
  // r1b-money-08: the ledger and the claims agree
  const report = await runReconcile();
  const bad = report.mismatches.filter((m) =>
    ['ledger_posting_without_claim', 'claim_without_posting', 'claims_more_than_one'].includes(m.kind),
  );
  expect(bad).toEqual([]);
  stats.claims += claims.length;
}

// ---------- harness ----------

const original = { ...orderDeps };
const originalCheckout = orderSettings.checkout;
const originalReconcile = { ...reconcileDeps };
let world: World | null = null;

async function freshWorld(): Promise<World> {
  await getDb().execute(
    sql`TRUNCATE payment_claims, payment_hints, batch_rows, batches, org_orders, orgs, audit_log, refunds, receipts,
        ledger_entries, cards, provider_events, built_ops, orders RESTART IDENTITY CASCADE`,
  );
  const redis = getRedis();
  // a landing counts the paid card on the wallet window (r2-money-01): every run starts with empty windows
  const keys = [
    ...(await redis.keys('provider:*')),
    ...(await redis.keys('kestrel:*')),
    ...(await redis.keys('fraud:vel:*')),
  ];
  if (keys.length) await redis.del(...keys);
  const chain = new FakeChain(4663, crypto.randomUUID());
  const w: World = {
    chain,
    singles: [],
    batch: { id: '', orgId: '', rows: [], paid: [], expiresAt: 0 },
    strangerTxs: new Set(),
    known: [],
    now: Date.now(),
    steps: 0,
  };
  world = w;
  relayState = 'pending';
  const paths: Path[] = ['atomic', 'twoTx', 'eth', 'contract', 'atomic', 'bundled'];
  for (let i = 0; i < SINGLES; i++) w.singles.push(await newSingle(w, paths[i] as Path, i));
  w.batch = await newBatch(w);
  return w;
}

beforeAll(async () => {
  await runMigrations(config.DATABASE_URL);
  orderDeps.receipts = () => (world as World).chain.reader() as never;
  orderDeps.logs = () => (world as World).chain.reader() as never;
  orderDeps.relayStatus = async () => relayState;
  orderDeps.now = () => (world as World).now;
  orderDeps.alert = async () => false;
  orderDeps.provider = () => mockProvider;
  orderSettings.checkout = () => CHECKOUT;
  reconcileDeps.now = () => (world as World).now;
  reconcileDeps.alert = async () => false;
  reconcileDeps.sweepRelayRefunds = async () => ({ checked: 0, refunded: 0 });
  reconcileDeps.provider = () => mockProvider;
});
afterAll(async () => {
  Object.assign(orderDeps, original);
  orderSettings.checkout = originalCheckout;
  Object.assign(reconcileDeps, originalReconcile);
  // stats for the hand-back report
  process.stdout.write(`attribution property: ${JSON.stringify(stats)}\n`);
  await closeOrdersQueue();
  await closeDb();
  await closeRedis();
});

const SEED = process.env.PROPERTY_SEED ? Number(process.env.PROPERTY_SEED) : 20261221;
const RUNS = Number(process.env.PROPERTY_RUNS ?? 10);
const MIN_STEPS = 2_000;

describe('payment attribution property', () => {
  test(`seeded adversarial walk (seed ${SEED}, ${RUNS} runs, >= ${MIN_STEPS} steps)`, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(act, { minLength: 220, maxLength: 260 }), async (acts) => {
        const w = await freshWorld();
        for (const a of acts) {
          await step(w, a);
          await check(w);
        }
        await settle(w);
        stats.runs += 1;
        stats.steps += w.steps;
      }),
      { seed: SEED, numRuns: RUNS, endOnFailure: true, verbose: 1 },
    );
    stats.seeds.push(SEED);
    expect(stats.steps).toBeGreaterThanOrEqual(MIN_STEPS);
  }, 1_800_000);
});

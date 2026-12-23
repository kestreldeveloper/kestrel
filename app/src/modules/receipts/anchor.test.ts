// The anchor job end to end against ReceiptAnchor on a local anvil (chain 31337, 127.0.0.1 only): several hours
// anchored in order, a restart after a send, RPC failures before and after a broadcast, a stuck transaction replaced,
// root mismatches refused (an owner supersede, and an hour the owner anchored first), watch-only mode and lag alerts,
// a wrong key, and a late landing that rolls into the next hour. Keys are anvil's dev mnemonic accounts.
// Needs anvil on PATH and `forge build` done in contracts/ (the CI app job does both before `bun test`).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import {
  type Address,
  createPublicClient,
  createWalletClient,
  custom,
  type Hex,
  http,
  keccak256,
  type PublicClient,
  toHex,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { config } from '../../config';
import { closeDb, getDb } from '../../db/client';
import { runMigrations } from '../../db/migrate';
import { receiptHours } from '../../db/schema';
import { receiptAnchorAbi } from '../../shared/abi';
import { type AnchorClient, type AnchorDeps, runAnchorJob } from './anchor';
import { hourRoot, verifyReceipt, ZERO_ROOT } from './leaf';
import { insertOrder, resetReceiptTables } from './receipts.testkit';
import { receiptProof } from './routes';
import { getHour, getLeaf, leavesOf, sealHour } from './store';

const CONTRACTS = resolve(import.meta.dir, '../../../../contracts');
const PORT = Number(process.env.ANCHOR_TEST_ANVIL_PORT ?? 18722);
const RPC = `http://127.0.0.1:${PORT}`;
const MNEMONIC = 'test test test test test test test test test test test junk';
const owner = mnemonicToAccount(MNEMONIC, { addressIndex: 0 });
const anchorer = mnemonicToAccount(MNEMONIC, { addressIndex: 1 });
const stranger = mnemonicToAccount(MNEMONIC, { addressIndex: 2 });
const H0 = 490_600; // 2025-12-19 16:00 UTC: FIRST_HOUR (the deploy lands 10 minutes into it)
const LAG = 600;
const at = (hour: number, sec: number) => new Date((hour * 3600 + sec) * 1000);

let anvil: ReturnType<typeof Bun.spawn> | undefined;
let pub: PublicClient;
let ANCHOR: Address;
let chainNow = H0 * 3600 + 600;
const alerts: { key: string; level: string }[] = [];

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

/** Moves the chain clock (and the job's clock) to `t` and mines a block there. */
async function setTime(t: number) {
  chainNow = t;
  await rpc('evm_setNextBlockTimestamp', [t]);
  await rpc('evm_mine');
}

const ownerWallet = () => createWalletClient({ account: owner, chain: foundry, transport: http(RPC) });

async function ownerSend(functionName: 'anchor' | 'supersede', args: readonly unknown[]) {
  const hash = await ownerWallet().writeContract({
    address: ANCHOR,
    abi: receiptAnchorAbi,
    functionName,
    args: args as never,
  });
  expect((await pub.waitForTransactionReceipt({ hash })).status).toBe('success');
}

const rootOf = async (h: number) =>
  (await pub.readContract({
    address: ANCHOR,
    abi: receiptAnchorAbi,
    functionName: 'rootOf',
    args: [BigInt(h)],
  })) as Hex;
const nextHour = async () =>
  Number(await pub.readContract({ address: ANCHOR, abi: receiptAnchorAbi, functionName: 'nextHour' }));

function deps(over: Partial<AnchorDeps> = {}, settings: Partial<AnchorDeps['settings']> = {}): AnchorDeps {
  return {
    client: pub as unknown as AnchorClient,
    account: anchorer,
    anchor: ANCHOR,
    chainId: foundry.id,
    now: () => chainNow * 1000,
    alert: async (key, level) => {
      alerts.push({ key, level });
    },
    settings: {
      lagSec: LAG,
      maxHoursPerRun: 24,
      alertLagSec: 7200,
      stuckSec: 300,
      receiptTimeoutMs: 3000,
      verifyPerRun: 6,
      unconfirmedHours: 6,
      ...settings,
    },
    ...over,
  };
}

/** The real client with eth_sendRawTransaction replaced (the reads and receipts still reach anvil). */
function withSend(
  send: (args: { method: string; params: unknown }) => Promise<unknown>,
  crashBeforeReceipt = false,
): AnchorClient {
  const c = pub as unknown as AnchorClient;
  return {
    ...c,
    ...(crashBeforeReceipt
      ? {
          waitForTransactionReceipt: (async () => {
            throw new Error('worker stopped');
          }) as AnchorClient['waitForTransactionReceipt'],
        }
      : {}),
    request: (async (args: { method: string; params: unknown }) =>
      args.method === 'eth_sendRawTransaction'
        ? send(args)
        : c.request(args as never)) as AnchorClient['request'],
  };
}
const realSend = (args: { method: string; params: unknown }) =>
  (pub as unknown as AnchorClient).request(args as never);

/** The real client, on a node that has dropped the safe block's state: the public node answers that some of the time. */
function droppedSafe(): AnchorClient {
  const node = createPublicClient({
    chain: foundry,
    transport: custom({
      request: async ({ method, params }) => {
        if (method === 'eth_call' && (params as unknown[])[1] === 'safe')
          throw Object.assign(new Error('historical state 8b2e is not available'), { code: -32000 });
        return rpc(method, params as unknown[]);
      },
    }),
  });
  return {
    ...(pub as unknown as AnchorClient),
    readContract: node.readContract as AnchorClient['readContract'],
  };
}

const statusOf = async (h: number) => (await getHour(h))?.status;

const orders: Record<string, string> = {};

/** One more block, so the safe block (head - 1 on this anvil) covers everything mined so far, then a run. */
async function confirmRun(d: AnchorDeps = deps()) {
  await rpc('evm_mine');
  return runAnchorJob(d);
}

beforeAll(async () => {
  if (!Bun.which('anvil')) throw new Error('anvil is not on PATH (install Foundry 1.8.4)');
  const art = join(CONTRACTS, 'out/ReceiptAnchor.sol/ReceiptAnchor.json');
  if (!existsSync(art)) throw new Error('contracts/out is missing: run `forge build` in contracts/ first');
  // --slots-in-an-epoch 1: the safe block trails the head by one block (Robinhood Chain: about 12 minutes)
  anvil = Bun.spawn(
    [
      'anvil',
      '--host',
      '127.0.0.1',
      '--port',
      String(PORT),
      '--chain-id',
      '31337',
      '--slots-in-an-epoch',
      '1',
      '--timestamp',
      String(chainNow),
    ],
    { stdout: 'ignore', stderr: 'pipe' },
  );
  for (let i = 0; ; i++) {
    try {
      if ((await rpc<string>('eth_chainId')) === '0x7a69') break;
    } catch {}
    if (i > 100) throw new Error('anvil did not start');
    await Bun.sleep(100);
  }
  pub = createPublicClient({ chain: foundry, transport: http(RPC), pollingInterval: 100 }) as PublicClient;
  const bytecode = JSON.parse(readFileSync(art, 'utf8')).bytecode.object as Hex;
  const hash = await ownerWallet().deployContract({
    abi: receiptAnchorAbi,
    bytecode,
    args: [owner.address, anchorer.address],
  });
  ANCHOR = (await pub.waitForTransactionReceipt({ hash })).contractAddress as Address;
  expect(await nextHour()).toBe(H0);

  await runMigrations(config.DATABASE_URL);
  await getDb().execute(sql`TRUNCATE orders RESTART IDENTITY CASCADE`);
  await resetReceiptTables();
  // landed before FIRST_HOUR (sealed into H0), two in H0, none in H0+1, one in H0+2 paid in ETH, one never landed
  orders.early = await insertOrder({ landedAt: at(H0 - 5, 100) });
  orders.a = await insertOrder({ landedAt: at(H0, 900) });
  orders.b = await insertOrder({ landedAt: at(H0, 3599), txHash: null });
  orders.c = await insertOrder({
    landedAt: at(H0 + 2, 1),
    payWith: 'ETH',
    amountIn: 10n ** 16n,
    fee: 10n ** 14n,
  });
  orders.unlanded = await insertOrder({ landedAt: null });
});

afterAll(async () => {
  anvil?.kill();
  await closeDb();
});

const hours = (r: { mined: { hour: number }[] }) => r.mined.map((m) => m.hour);

describe('anchor job on anvil', () => {
  test('waits until the hour has ended and the lag has passed', async () => {
    await setTime(H0 * 3600 + 3600 + LAG - 1); // one second short of the lag
    const r = await runAnchorJob(deps());
    expect(r.state).toBe('ok');
    expect(r.mined).toEqual([]);
    expect(r.reason).toBe(`hour ${H0} not ready`);
    expect(await getHour(H0)).toBeNull(); // not even sealed
  });

  test('anchors finished hours in order, one transaction each, capped per run; anchored only once safe', async () => {
    await setTime((H0 + 3) * 3600 + LAG + 5); // H0, H0+1, H0+2 are due
    const first = await runAnchorJob(deps({}, { maxHoursPerRun: 1 }));
    // a node without the safe block's state does not hold an hour up
    const second = await runAnchorJob(deps({ client: droppedSafe() }, { maxHoursPerRun: 1 }));
    expect([first.state, second.state]).toEqual(['ok', 'ok']);
    expect([hours(first), hours(second)]).toEqual([[H0], [H0 + 1]]);
    expect(await nextHour()).toBe(H0 + 2);
    // mined, but the safe block does not hold them yet: still sealed, the proof says not anchored
    expect(await statusOf(H0)).toBe('sealed');
    expect((await receiptProof(orders.a as string))?.anchored).toBe(false);

    const h0 = await getHour(H0);
    expect(h0?.leafCount).toBe(3); // early + a + b
    expect(await rootOf(H0)).toBe(h0?.root as Hex);
    expect(hourRoot((await leavesOf(H0)).map((l) => l.leaf as Hex))).toBe(h0?.root as Hex);
    expect((await getHour(H0 + 1))?.root).toBe(ZERO_ROOT); // an empty hour anchors the zero root
    expect(await rootOf(H0 + 1)).toBe(ZERO_ROOT);
    expect(await getLeaf(orders.unlanded as string)).toBeNull();
    expect(alerts).toEqual([]);
  });

  test('a node that no longer has the safe block: nothing is confirmed or reported, until hours go by', async () => {
    const client = droppedSafe();
    const r = await runAnchorJob(deps({ client }, { maxHoursPerRun: 0 }));
    expect(r.state).toBe('ok');
    expect(r.confirmed).toEqual([]);
    expect(await statusOf(H0)).toBe('sealed'); // on chain, but never called anchored without the safe block
    expect(alerts).toEqual([]);
    // hours later it is still not confirmed: that is worth a message
    await runAnchorJob(deps({ client }, { maxHoursPerRun: 0, unconfirmedHours: 1 }));
    expect(alerts.map((a) => a.key)).toEqual(['receipts:anchor-unconfirmed']);
    alerts.length = 0;
    // any other failure of the same read still ends the run with the warning
    const real = pub as unknown as AnchorClient;
    const down = {
      ...real,
      readContract: (async (a: { blockTag?: string }) => {
        if (a.blockTag === 'safe') throw new Error('connection reset');
        return real.readContract(a as never);
      }) as unknown as AnchorClient['readContract'],
    };
    expect((await runAnchorJob(deps({ client: down }, { maxHoursPerRun: 0 }))).state).toBe('error');
    expect(alerts.map((a) => a.key)).toEqual(['receipts:anchor-failed']);
    alerts.length = 0;
  });

  test('a receipt that lands late in an hour already sealed goes into the next sealed hour, never left out', async () => {
    orders.late = await insertOrder({ landedAt: at(H0, 1800) });
    const r = await confirmRun();
    expect(r.confirmed).toEqual([H0, H0 + 1]);
    expect(await statusOf(H0)).toBe('anchored');
    expect(hours(r)).toEqual([H0 + 2]);
    const leaf = await getLeaf(orders.late as string);
    expect(leaf?.hour).toBe(H0 + 2);
    expect(leaf?.fields.landedAt).toBe(H0 * 3600 + 1800); // the real landing time is kept in the leaf
    expect((await getHour(H0 + 2))?.leafCount).toBe(2); // c + late

    // the proof endpoint's answers verify against the chain
    await confirmRun();
    for (const id of [orders.b, orders.late, orders.early]) {
      const p = await receiptProof(id as string);
      if (!p || p.hour === null) throw new Error('no proof');
      expect(p.anchored).toBe(true);
      expect(verifyReceipt(p.receipt, p.proof, await rootOf(p.hour))).toBe(true);
    }
    const pb = await receiptProof(orders.b as string);
    expect(pb && pb.hour !== null ? pb.receipt.txHash : null).toBe(ZERO_ROOT); // no payment tx: zero
  });

  test('a broadcast that never reached the node is sent again as the same signed bytes', async () => {
    await setTime((H0 + 4) * 3600 + LAG + 5);
    const nonce = await pub.getTransactionCount({ address: anchorer.address });
    const r1 = await runAnchorJob(
      deps(
        {
          client: withSend(async () => {
            throw new Error('fetch failed: connection reset');
          }),
        },
        { receiptTimeoutMs: 300 },
      ),
    );
    expect(r1.mined).toEqual([]);
    expect(await nextHour()).toBe(H0 + 3);
    const row = await getHour(H0 + 3);
    expect(row?.txNonce).toBe(nonce); // hash, nonce and bytes stored before the broadcast
    expect(keccak256(row?.txRaw as Hex)).toBe(row?.txHash as Hex);
    const r2 = await runAnchorJob(deps()); // a fresh run (a restarted worker reads the same tables)
    expect(r2.mined).toEqual([{ hour: H0 + 3, root: row?.root as Hex, txHash: row?.txHash as Hex }]);
    expect(await pub.getTransactionCount({ address: anchorer.address })).toBe(nonce + 1);
  });

  test('a crash after the broadcast: the next run finds the mined transaction and sends nothing', async () => {
    await setTime((H0 + 5) * 3600 + LAG + 5);
    const nonce = await pub.getTransactionCount({ address: anchorer.address });
    const r1 = await runAnchorJob(
      deps({
        client: withSend(async (a) => {
          await realSend(a);
          throw new Error('socket hang up');
        }, true),
      }),
    );
    expect(r1.state).toBe('ok');
    const sent = (await getHour(H0 + 4))?.txHash as Hex;
    expect((await pub.waitForTransactionReceipt({ hash: sent })).status).toBe('success'); // it did land
    expect(await nextHour()).toBe(H0 + 5);
    const r2 = await runAnchorJob(deps()); // the chain is past H0+4: nothing to send, H0+5 is not due
    expect(r2.state).toBe('ok');
    expect(r2.mined).toEqual([]);
    expect(await rootOf(H0 + 4)).toBe((await getHour(H0 + 4))?.root as Hex);
    expect(await pub.getTransactionCount({ address: anchorer.address })).toBe(nonce + 1);
    await confirmRun();
    expect(await statusOf(H0 + 4)).toBe('anchored');
  });

  test('a stored transaction whose nonce went to another transaction is dead: a new one is signed', async () => {
    await setTime((H0 + 6) * 3600 + LAG + 5);
    const r1 = await runAnchorJob(
      deps(
        {
          client: withSend(async () => {
            throw new Error('timeout');
          }),
        },
        { receiptTimeoutMs: 300 },
      ),
    );
    expect(r1.mined).toEqual([]);
    const dead = await getHour(H0 + 5);
    // the anchorer key spends that nonce elsewhere
    const w = createWalletClient({ account: anchorer, chain: foundry, transport: http(RPC) });
    await pub.waitForTransactionReceipt({
      hash: await w.sendTransaction({ to: anchorer.address, value: 0n, nonce: dead?.txNonce as number }),
    });
    const r2 = await runAnchorJob(deps());
    expect(hours(r2)).toEqual([H0 + 5]);
    expect(r2.mined[0]?.txHash).not.toBe(dead?.txHash as Hex);
    expect((await getHour(H0 + 5))?.txNonce).toBe((dead?.txNonce as number) + 1);
  });

  test('an RPC outage on reads: the run fails with a warning and writes nothing', async () => {
    await setTime((H0 + 7) * 3600 + LAG + 5);
    const broken: AnchorClient = {
      ...(pub as unknown as AnchorClient),
      readContract: (async () => {
        throw new Error('HTTP request failed: 503');
      }) as AnchorClient['readContract'],
    };
    const r = await runAnchorJob(deps({ client: broken }));
    expect(r.state).toBe('error');
    expect(alerts.pop()).toEqual({ key: 'receipts:anchor-failed', level: 'warning' });
    expect(await getHour(H0 + 6)).toBeNull();
  });

  test('a stuck transaction is rebroadcast as signed (never re-signed) and alerted', async () => {
    await rpc('evm_setAutomine', [false]);
    let stuckHash: string | null = null;
    try {
      const r1 = await runAnchorJob(deps({}, { receiptTimeoutMs: 300 }));
      expect(r1.mined).toEqual([]);
      stuckHash = (await getHour(H0 + 6))?.txHash ?? null;
      // still young: the next run waits
      const r2 = await runAnchorJob(deps({}, { receiptTimeoutMs: 300 }));
      expect(r2.reason).toContain('pending');
      // past the stuck window: the same bytes again, and a warning
      chainNow += 301;
      await runAnchorJob(deps({}, { receiptTimeoutMs: 300 }));
      expect(alerts.pop()).toEqual({ key: `receipts:anchor-stuck:${H0 + 6}`, level: 'warning' });
      expect((await getHour(H0 + 6))?.txHash).toBe(stuckHash as string);
      await rpc('evm_mine');
    } finally {
      await rpc('evm_setAutomine', [true]);
    }
    const r = await runAnchorJob(deps()); // the chain is past H0+6 now: nothing to send
    expect(r.state).toBe('ok');
    expect(r.mined).toEqual([]);
    expect((await pub.getTransactionReceipt({ hash: stuckHash as Hex })).status).toBe('success'); // the first bytes
    expect(await nextHour()).toBe(H0 + 7);
  });

  test('an owner supersede of an anchored hour is caught: critical alert, nothing more is sent until it is put back', async () => {
    await setTime((H0 + 9) * 3600 + LAG + 5); // H0+7 and H0+8 due
    await confirmRun(deps({}, { maxHoursPerRun: 0 })); // settle everything mined so far
    expect(await statusOf(H0)).toBe('anchored');
    const good = (await getHour(H0)) as { root: string };
    await ownerSend('supersede', [BigInt(H0), keccak256(toHex('another root')), 'test']);
    const r = await runAnchorJob(deps({}, { verifyPerRun: 50 }));
    expect(r.state).toBe('halted');
    expect(r.mined).toEqual([]);
    expect(await statusOf(H0)).toBe('mismatch');
    expect(alerts.pop()).toEqual({ key: `receipts:root-mismatch:${H0}`, level: 'critical' });
    expect(alerts).toEqual([]); // one alert per cause per run
    expect(await nextHour()).toBe(H0 + 7); // no send while a mismatch stands
    expect((await receiptProof(orders.a as string))?.anchored).toBe(false);
    // a second run stays halted (the job never supersedes: owner only)
    expect((await runAnchorJob(deps())).state).toBe('halted');
    alerts.length = 0;
    // the owner puts the sealed root back: the job resumes, and H0 is anchored again once safe
    await ownerSend('supersede', [BigInt(H0), good.root, 'restore']);
    const r2 = await confirmRun();
    expect(r2.state).toBe('ok');
    expect(hours(r2)).toEqual([H0 + 7, H0 + 8]);
    await confirmRun();
    expect(await statusOf(H0)).toBe('anchored');
    expect(alerts).toEqual([]);
  });

  test('an hour the owner anchored first with another root is refused, not superseded', async () => {
    await setTime((H0 + 10) * 3600 + LAG + 5);
    orders.d = await insertOrder({ landedAt: at(H0 + 9, 10) });
    const sealed = await sealHour(H0 + 9, foundry.id);
    expect(sealed.leafCount).toBe(1);
    await ownerSend('anchor', [BigInt(H0 + 9), ZERO_ROOT]);
    const r = await runAnchorJob(deps());
    expect(r.state).toBe('halted');
    expect(await statusOf(H0 + 9)).toBe('mismatch');
    expect(await rootOf(H0 + 9)).toBe(ZERO_ROOT); // untouched
    expect(alerts.pop()).toEqual({ key: `receipts:root-mismatch:${H0 + 9}`, level: 'critical' });
    // the owner corrects it to the sealed root
    await ownerSend('supersede', [BigInt(H0 + 9), sealed.root, 'correct']);
    expect((await runAnchorJob(deps())).state).toBe('ok');
    await confirmRun();
    expect(await statusOf(H0 + 9)).toBe('anchored');
    alerts.length = 0;
  });

  test('a row edited after sealing is refused before any send', async () => {
    await setTime((H0 + 11) * 3600 + LAG + 5);
    const row = await sealHour(H0 + 10, foundry.id);
    await getDb()
      .update(receiptHours)
      .set({ root: keccak256(toHex('tampered')) })
      .where(eq(receiptHours.hour, row.hour));
    const r = await runAnchorJob(deps());
    expect(r.state).toBe('halted');
    expect(alerts.pop()).toEqual({ key: `receipts:bad-row:${H0 + 10}`, level: 'critical' });
    expect(await nextHour()).toBe(H0 + 10);
    await getDb().update(receiptHours).set({ root: row.root }).where(eq(receiptHours.hour, row.hour));
    expect(hours(await runAnchorJob(deps()))).toEqual([H0 + 10]);
  });

  test('without a key it only watches, and alerts once the oldest finished hour is over two hours late', async () => {
    await setTime((H0 + 14) * 3600 + 100); // H0+11 ended 2 h 100 s ago
    const r = await runAnchorJob(deps({ account: null }));
    expect(r.state).toBe('watching');
    expect(r.lagSec).toBe(7300);
    expect(r.confirmed).toEqual([H0 + 10]); // watching still confirms what the safe block holds
    expect(alerts.pop()).toEqual({ key: 'receipts:anchor-lag', level: 'critical' });
    expect(await getHour(H0 + 11)).toBeNull();
  });

  test('a key that is not the contract’s anchorer sends nothing', async () => {
    const r = await runAnchorJob(deps({ account: stranger }));
    expect(r.state).toBe('halted');
    expect(alerts.some((a) => a.key === 'receipts:anchorer-changed')).toBe(true);
    expect(await nextHour()).toBe(H0 + 11);
    alerts.length = 0;
    // and the right key catches up the backlog
    expect(hours(await runAnchorJob(deps()))).toEqual([H0 + 11, H0 + 12]);
    expect(alerts).toEqual([]);
  });
});

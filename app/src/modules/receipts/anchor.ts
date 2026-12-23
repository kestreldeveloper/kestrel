import {
  type Address,
  BaseError,
  type BlockTag,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  encodeFunctionData,
  type Hex,
  keccak256,
  type LocalAccount,
  type PublicClient,
  TransactionNotFoundError,
} from 'viem';
import { logger } from '../../lib/logger';
import { receiptAnchorAbi } from '../../shared/abi';
import { ZERO_ROOT } from './leaf';
import {
  anchoredToVerify,
  clearSent,
  getHour,
  HOUR_SEC,
  type HourRow,
  hourProblem,
  markVerified,
  mismatchedHours,
  recordSent,
  sealedBelow,
  sealHour,
  setStatus,
} from './store';

// The hourly anchoring job (SECURITY.md "Receipt anchoring"). Each run:
//  1. reads ReceiptAnchor first (nextHour, anchorer, roots), so a re-run after any failure is a no-op for hours the
//     chain already holds;
//  2. reconciles: a sealed row below nextHour becomes `anchored` only once the `safe` block holds its root (not on
//     receipt: the head can still reorg), and `mismatch` (critical alert) when the chain holds another root. A few
//     anchored rows are read back each run, so an owner supersede shows up too. While any row is in mismatch the job
//     sends nothing: it never supersedes (owner only);
//  3. anchors contiguously from nextHour, one transaction per hour, at most ANCHOR_MAX_HOURS_PER_RUN per run, and only
//     once the hour ended ANCHOR_LAG_SEC ago (server clock) and the chain's clock has passed its end. The hour is
//     sealed (store.ts), re-checked against its leaves, simulated, then SIGNED FIRST: hash, nonce and the signed bytes
//     are stored before the broadcast. After a broadcast that may have reached the node, only those same bytes are
//     ever sent again (a dropped or stuck transaction is rebroadcast, never re-signed), so one hour can never have two
//     live transactions. A new transaction is signed only when the stored one is provably dead: it reverted, or its
//     nonce was used by another transaction and it has no receipt;
//  4. stops at the first failure (nothing later is sent, so no hour is skipped) and alerts; the next run starts again
//     from the chain. The lag alert (> ANCHOR_ALERT_LAG_SEC) is raised after the run's sends.
// Without a key it only watches (steps 1, 2 and the lag alert).

export type AnchorClient = Pick<
  PublicClient,
  | 'readContract'
  | 'getBlock'
  | 'getTransactionCount'
  | 'getGasPrice'
  | 'estimateGas'
  | 'getTransactionReceipt'
  | 'getTransaction'
  | 'simulateContract'
  | 'waitForTransactionReceipt'
  | 'request'
>;

export type AlertFn = (
  key: string,
  level: 'warning' | 'critical',
  message: string,
  details?: Record<string, unknown>,
) => Promise<unknown>;

export type AnchorSettings = {
  lagSec: number;
  maxHoursPerRun: number;
  alertLagSec: number;
  /** A pending anchor transaction older than this is rebroadcast (same bytes) and alerted. */
  stuckSec: number;
  receiptTimeoutMs: number;
  /** Anchored hours read back from the chain per run (least recently checked first, within the last week). */
  verifyPerRun: number;
  /** Hours on chain this long without being confirmed at the safe block are alerted. */
  unconfirmedHours: number;
};

export type AnchorDeps = {
  client: AnchorClient;
  /** The anchorer key (decrypted keystore). Null: watch only. */
  account: LocalAccount | null;
  anchor: Address;
  chainId: number;
  now: () => number;
  alert: AlertFn;
  settings: AnchorSettings;
};

export type AnchorRun = {
  state: 'ok' | 'watching' | 'halted' | 'error';
  /** The chain's nextHour (latest block) when the run ended. */
  nextHour: number | null;
  lagSec: number | null;
  /** Hours whose anchor transaction was mined in this run (marked anchored once the safe block holds them). */
  mined: { hour: number; root: Hex; txHash: Hex | null }[];
  /** Hours marked anchored in this run (their root is in the safe block). */
  confirmed: number[];
  reason?: string;
};

/** Errors the node gives before it accepts a transaction: nothing was sent. */
const DEFINITE_REJECT =
  /insufficient funds|intrinsic gas too low|exceeds block gas limit|invalid sender|invalid chain id/i;
const VERIFY_WINDOW_HOURS = 168;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The contract error name inside a viem error, or null when the failure is not a revert (an RPC outage). */
export function revertName(e: unknown): string | null {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) return r.data?.errorName ?? r.reason ?? 'reverted';
  }
  return null;
}

/** The public node keeps state for 6,000 to 9,000 blocks and the safe block trails by about 7,000: some reads fail. */
const isDroppedState = (e: unknown) =>
  e instanceof BaseError && /historical state .*not available|missing trie node/i.test(e.details ?? '');

class Halt extends Error {}

export async function runAnchorOnce(deps: AnchorDeps): Promise<AnchorRun> {
  const run = await anchorPass(deps);
  // the lag after this run's sends: the oldest finished hour not on chain, counted from its end
  if (run.lagSec !== null && run.lagSec > deps.settings.alertLagSec)
    await deps.alert(
      'receipts:anchor-lag',
      'critical',
      `Receipt anchoring is ${Math.round(run.lagSec / 60)} min behind: hour ${run.nextHour} ended that long ago and is not anchored (${run.state}${run.reason ? `: ${run.reason}` : ''}).`,
      { nextHour: run.nextHour, lagSec: run.lagSec, signer: deps.account ? 'configured' : 'none' },
    );
  return run;
}

async function anchorPass(deps: AnchorDeps): Promise<AnchorRun> {
  const { client, anchor, settings: s } = deps;
  const read = <T>(functionName: string, args: unknown[] = [], blockTag: BlockTag = 'latest') =>
    client.readContract({
      address: anchor,
      abi: receiptAnchorAbi,
      functionName: functionName as never,
      args: args as never,
      blockTag,
    }) as Promise<T>;
  const rootOf = async (h: number, tag: BlockTag = 'latest') =>
    ((await read<Hex>('rootOf', [BigInt(h)], tag)) as string).toLowerCase() as Hex;

  // state the node has dropped is not a failed run: nothing is confirmed in this one, the next asks again
  const safe = <T>(p: Promise<T>) =>
    p.catch((e: unknown) => {
      if (isDroppedState(e)) return null;
      throw e;
    });
  const [nextBig, safeNextBig, anchorer, block] = await Promise.all([
    read<bigint>('nextHour'),
    // right after the deploy the safe block predates the contract (no code there): nothing is safe yet
    safe(read<bigint>('nextHour', [], 'safe')).catch((e: unknown) => {
      if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionZeroDataError)) return 0n;
      throw e;
    }),
    read<Address>('anchorer'),
    client.getBlock({ blockTag: 'latest' }),
  ]);
  let next = Number(nextBig);
  const safeNext = Number(safeNextBig ?? 0n);
  const nowSec = Math.floor(deps.now() / 1000);
  const chainSec = Number(block.timestamp);
  const mined: AnchorRun['mined'] = [];
  const confirmed: number[] = [];
  const out = (state: AnchorRun['state'], reason?: string): AnchorRun => ({
    state,
    nextHour: next,
    lagSec: Math.max(0, nowSec - (next + 1) * HOUR_SEC),
    mined,
    confirmed,
    ...(reason ? { reason } : {}),
  });

  const alerted = new Set<number>();
  const mismatch = async (row: HourRow, onChain: Hex) => {
    await setStatus(row.hour, 'mismatch', onChain);
    if (alerted.has(row.hour)) return;
    alerted.add(row.hour);
    await deps.alert(
      `receipts:root-mismatch:${row.hour}`,
      'critical',
      `ReceiptAnchor hour ${row.hour} holds ${onChain}, the sealed root is ${row.root}. Anchoring stopped: only the owner can supersede (SECURITY.md, Receipt anchoring).`,
      { hour: row.hour, chainRoot: onChain, sealedRoot: row.root, leaves: row.leafCount },
    );
  };

  // sealed rows the chain has passed: anchored once the safe block holds the same root; a different root at the head
  // is a mismatch at once (sending stops, the safe direction); otherwise wait for the safe block
  let late = false;
  for (const row of await sealedBelow(next, 50)) {
    const head = await rootOf(row.hour);
    if (!same(head, row.root)) await mismatch(row, head);
    else if (row.hour < safeNext && same((await safe(rootOf(row.hour, 'safe'))) ?? '', row.root)) {
      await setStatus(row.hour, 'anchored', head);
      confirmed.push(row.hour);
    } else if (nowSec >= (row.hour + 1 + s.unconfirmedHours) * HOUR_SEC && !late) {
      late = true;
      await deps.alert(
        'receipts:anchor-unconfirmed',
        'warning',
        `Receipt hour ${row.hour} is on chain but not confirmed at the safe block for over ${s.unconfirmedHours} h.`,
        { hour: row.hour },
      );
    }
  }
  for (const row of await anchoredToVerify(next - VERIFY_WINDOW_HOURS, s.verifyPerRun)) {
    const head = await rootOf(row.hour);
    if (same(head, row.root)) await markVerified(row.hour);
    else await mismatch(row, head);
  }
  const stillBad: number[] = [];
  for (const row of await mismatchedHours()) {
    if (row.hour >= next) continue;
    const head = await rootOf(row.hour);
    // put back by the owner: sealed again, and anchored once the safe block shows it
    if (same(head, row.root)) await setStatus(row.hour, 'sealed', head);
    else {
      stillBad.push(row.hour);
      await mismatch(row, head);
    }
  }

  if (stillBad.length) return out('halted', `root mismatch at hour ${stillBad.join(', ')}`);
  const account = deps.account;
  if (!account) return out('watching', 'no anchorer key configured');
  if (!same(anchorer, account.address)) {
    await deps.alert(
      'receipts:anchorer-changed',
      'critical',
      `ReceiptAnchor's anchorer is ${anchorer}, not this worker's key ${account.address}: nothing is anchored until they match.`,
      { anchorer, key: account.address },
    );
    return out('halted', 'anchorer is another address');
  }

  try {
    for (let i = 0; i < s.maxHoursPerRun; i++) {
      const h = next;
      const end = (h + 1) * HOUR_SEC;
      if (nowSec < end + s.lagSec || chainSec < end) return out('ok', `hour ${h} not ready`);
      const row = (await getHour(h)) ?? (await sealHour(h, deps.chainId));
      const problem = await hourProblem(row);
      if (problem) {
        await deps.alert(
          `receipts:bad-row:${h}`,
          'critical',
          `Sealed receipt hour ${h} does not match its leaves (${problem}); not anchored, the job waits at this hour.`,
          { hour: h },
        );
        return out('halted', `hour ${h}: ${problem}`);
      }
      let hash: Hex;
      const pending = await settlePending(deps, row);
      if (pending.kind === 'wait') return out('ok', `hour ${h}: transaction ${row.txHash} pending`);
      if (pending.kind === 'inflight') hash = pending.hash;
      else {
        // nothing live for this hour: read the chain again before signing (a mined earlier send, or the owner)
        next = Number(await read<bigint>('nextHour'));
        if (next > h) {
          const head = await rootOf(h);
          if (!same(head, row.root)) {
            await mismatch(row, head);
            return out('halted', `root mismatch at hour ${h}`);
          }
          mined.push({ hour: h, root: row.root as Hex, txHash: (row.txHash as Hex | null) ?? null });
          continue;
        }
        if (next !== h) throw new Error(`chain nextHour ${next} is below the hour being anchored ${h}`);
        hash = await signAndSend(deps, h, row.root as Hex);
      }
      const rc = await client
        .waitForTransactionReceipt({ hash, timeout: s.receiptTimeoutMs })
        .catch(() => null);
      if (!rc) return out('ok', `hour ${h}: transaction ${hash} sent, receipt not seen yet`);
      if (rc.status !== 'success') {
        await clearSent(h);
        throw new Error(`anchor(${h}) reverted in ${hash}`);
      }
      next = Number(await read<bigint>('nextHour'));
      if (next <= h) throw new Error(`anchor(${h}) mined in ${hash} but nextHour is ${next}`);
      const head = await rootOf(h);
      if (!same(head, row.root)) {
        await mismatch(row, head);
        return out('halted', `root mismatch at hour ${h}`);
      }
      mined.push({ hour: h, root: row.root as Hex, txHash: hash });
      logger.info({ hour: h, root: row.root, leaves: row.leafCount, tx: hash }, 'receipt hour anchor mined');
    }
    return out('ok');
  } catch (e) {
    if (e instanceof Halt) return out('halted', e.message);
    throw e;
  }
}

type Pending = { kind: 'none' } | { kind: 'wait' } | { kind: 'inflight'; hash: Hex };

/**
 * The stored transaction of this hour, if any. 'wait' while it is pending; 'inflight' when it was rebroadcast (the
 * same signed bytes) and its receipt should be awaited; 'none' when nothing is live: none stored, mined (success),
 * reverted, or dead because its nonce went to another transaction. Only 'none' lets the caller sign a new one.
 */
async function settlePending(deps: AnchorDeps, row: HourRow): Promise<Pending> {
  if (!row.txHash || row.txNonce === null || !row.txRaw) return { kind: 'none' };
  const hash = row.txHash as Hex;
  const raw = row.txRaw as Hex;
  const { client } = deps;
  const rc = await client.getTransactionReceipt({ hash }).catch(() => null);
  if (rc) {
    if (rc.status !== 'success') await clearSent(row.hour);
    return { kind: 'none' };
  }
  const tx = await client.getTransaction({ hash }).catch((e: unknown) => {
    if (e instanceof TransactionNotFoundError) return null;
    throw e; // an RPC failure is not "unknown": never act on a flaky read
  });
  if (!tx) {
    const used = await client.getTransactionCount({
      address: (deps.account as LocalAccount).address,
      blockTag: 'latest',
    });
    if (used > row.txNonce) {
      // the nonce went to another transaction and this one has no receipt: it can never mine
      await clearSent(row.hour);
      return { kind: 'none' };
    }
    await broadcast(deps, row.hour, raw, hash, row.txNonce); // dropped or never received: the same bytes again
    return { kind: 'inflight', hash };
  }
  const age = deps.now() - (row.txSentAt?.getTime() ?? 0);
  if (age < deps.settings.stuckSec * 1000) return { kind: 'wait' };
  await deps.alert(
    `receipts:anchor-stuck:${row.hour}`,
    'warning',
    `The anchor transaction for hour ${row.hour} (${hash}, nonce ${row.txNonce}) has been pending for ${Math.round(age / 60_000)} min; rebroadcast as signed. If gas prices rose past it, see SECURITY.md, Receipt anchoring.`,
    { hour: row.hour, hash, nonce: row.txNonce },
  );
  await broadcast(deps, row.hour, raw, hash, row.txNonce);
  return { kind: 'wait' };
}

/** Simulates, signs, stores (hash, nonce and the signed bytes), then broadcasts anchor(hour, root). */
async function signAndSend(deps: AnchorDeps, hour: number, root: Hex): Promise<Hex> {
  const { client, anchor } = deps;
  const account = deps.account as LocalAccount;
  try {
    await client.simulateContract({
      address: anchor,
      abi: receiptAnchorAbi,
      functionName: 'anchor',
      args: [BigInt(hour), root],
      account,
    });
  } catch (e) {
    const name = revertName(e);
    if (name === 'HourNotOver' || name === 'OutOfOrder')
      throw new Error(`anchor(${hour}) would revert: ${name}`);
    if (name) {
      await deps.alert(
        `receipts:anchor-refused:${name}`,
        'critical',
        `anchor(${hour}) is refused by ReceiptAnchor: ${name}.`,
        { hour },
      );
      throw new Halt(`anchor(${hour}) refused: ${name}`);
    }
    throw e;
  }
  const data = encodeFunctionData({
    abi: receiptAnchorAbi,
    functionName: 'anchor',
    args: [BigInt(hour), root],
  });
  const [nonce, price] = await Promise.all([
    client.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    client.getGasPrice(),
  ]);
  const gas = ((await client.estimateGas({ account: account.address, to: anchor, data })) * 12n) / 10n;
  const raw = await account.signTransaction({
    chainId: deps.chainId,
    type: 'legacy',
    to: anchor,
    data,
    nonce,
    gas,
    gasPrice: (price * 11n) / 10n,
  });
  const hash = keccak256(raw);
  await recordSent(hour, hash, nonce, raw, new Date(deps.now()));
  await broadcast(deps, hour, raw, hash, nonce);
  logger.info({ hour, hash, nonce, root, empty: root === ZERO_ROOT }, 'anchor transaction sent');
  return hash;
}

/** Sends signed bytes. A definite node refusal means nothing was sent (the row is cleared); anything else may have
 * reached the node, so the stored bytes stay and the next run settles them. */
async function broadcast(deps: AnchorDeps, hour: number, raw: Hex, hash: Hex, nonce: number): Promise<void> {
  try {
    await deps.client.request({ method: 'eth_sendRawTransaction', params: [raw] });
  } catch (e) {
    const msg = e instanceof Error ? `${e.name} ${e.message}` : String(e);
    if (DEFINITE_REJECT.test(msg)) {
      await clearSent(hour);
      throw new Error(`anchor(${hour}) rejected by the node: ${msg.slice(0, 200)}`);
    }
    logger.warn({ hour, hash, nonce, err: msg.slice(0, 200) }, 'anchor broadcast outcome unknown');
  }
}

/** One run that never throws: a failure is a (deduped) warning alert and the next run starts again from the chain. */
export async function runAnchorJob(deps: AnchorDeps): Promise<AnchorRun> {
  try {
    return await runAnchorOnce(deps);
  } catch (e) {
    const reason = e instanceof Error ? e.message.slice(0, 300) : String(e);
    await deps.alert('receipts:anchor-failed', 'warning', `Receipt anchoring run failed: ${reason}`, {});
    return { state: 'error', nextHour: null, lagSec: null, mined: [], confirmed: [], reason };
  }
}

import { createPublicClient, formatLog, type Hex, http, type Log, toHex } from 'viem';
import { config } from '../../config';
import { logsClient } from '../../lib/viem';

// eth_getLogs over a small recent window, for the payment search (security review r1b-money-02): the worker finds an
// order's Relay deposit by its deposit id even when nobody reported the right hash. The depository's events index no
// field, so the query filters by address and topic0 and the id is matched by the caller.
// The RPC pool serves it (RPC_URLS first when set; the public RPC keeps only about 10 minutes of state).

export type LogQuery = {
  address: string | readonly string[];
  topics: readonly (Hex | readonly Hex[] | null)[];
  fromBlock: bigint;
  toBlock: bigint;
};

export type LogReader = {
  getBlockNumber(): Promise<bigint>;
  getLogs(q: LogQuery): Promise<Log<bigint, number, false>[]>;
};

type Requester = { request(a: { method: string; params: unknown[] }): Promise<unknown> };

const getLogsParams = (q: LogQuery) => [
  {
    address: (Array.isArray(q.address) ? q.address : [q.address]) as Hex[],
    topics: q.topics as Hex[],
    fromBlock: toHex(q.fromBlock),
    toBlock: toHex(q.toBlock),
  },
];

/** Private RPC_URLS entries, one client each, built on first use (they keep history the public RPC drops). */
let privateClients: Requester[] | null = null;
function privates(): Requester[] {
  privateClients ??= config.RPC_URLS.map(
    (url) => createPublicClient({ transport: http(url, { retryCount: 0, timeout: 10_000 }) }) as never,
  );
  return privateClients;
}

/**
 * The search's eth_getLogs: each private RPC_URLS entry first, in order, then the pool (public first). A private
 * endpoint that refuses the range (free plans cap it) or fails is skipped for this call.
 */
export async function getLogsPrivateFirst(
  q: LogQuery,
  o: { privates?: Requester[]; pool?: Requester } = {},
): Promise<Log<bigint, number, false>[]> {
  const params = getLogsParams(q);
  for (const c of o.privates ?? privates()) {
    try {
      const raw = (await c.request({ method: 'eth_getLogs', params })) as unknown[];
      return raw.map((l) => formatLog(l as never) as Log<bigint, number, false>);
    } catch {
      // next endpoint
    }
  }
  const raw = (await (o.pool ?? (logsClient as unknown as Requester)).request({
    method: 'eth_getLogs',
    params,
  })) as unknown[];
  return raw.map((l) => formatLog(l as never) as Log<bigint, number, false>);
}

/** The app's reader over the RPC pool (one instance, so the short cache below applies across orders). */
export const poolLogReader: LogReader = {
  getBlockNumber: () => logsClient.getBlockNumber({ cacheTime: 2_000 }),
  getLogs: (q) => getLogsPrivateFirst(q),
};

/** Results reused for this long per reader and query shape: one sweep over many orders makes one search. */
const CACHE_MS = 5_000;
const cache = new WeakMap<
  LogReader,
  Map<string, { at: number; from: bigint; to: bigint; logs: Log<bigint, number, false>[] }>
>();

/**
 * The logs matching `address` and `topics` over the last `blocks` blocks. A cached answer under five seconds old is
 * reused. Throws when the RPC fails (the caller waits and says so).
 */
export async function recentLogs(
  reader: LogReader,
  q: Omit<LogQuery, 'fromBlock' | 'toBlock'>,
  blocks: number,
  now: number,
): Promise<Log<bigint, number, false>[]> {
  const head = await reader.getBlockNumber();
  const from = head > BigInt(blocks) ? head - BigInt(blocks) : 0n;
  const k = JSON.stringify([q.address, q.topics]);
  let m = cache.get(reader);
  if (!m) {
    m = new Map();
    cache.set(reader, m);
  }
  const hit = m.get(k);
  // a few seconds stale at most; the next sweep reads again
  if (hit && now - hit.at < CACHE_MS && hit.from <= from) return hit.logs;
  const logs = await reader.getLogs({ ...q, fromBlock: from, toBlock: head });
  m.set(k, { at: now, from, to: head, logs });
  return logs;
}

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

// A chain-shaped stand-in for tests: every transaction has a receipt whose logs carry their own transaction hash,
// log index and block, exactly as a node returns them, and eth_getLogs filters by address, topic0 and block range.
// Test support only (no I/O); nothing in the app imports it.

export type LogSpec = { address: string; topics: Hex[]; data: Hex };

// Self-contained on purpose (the regression file also runs against older trees): the same event shapes as
// checkout/contract.ts, and the reader shapes of landed.ts.
const depositoryEventsAbi = parseAbi([
  'event RelayErc20Deposit(address from, address token, uint256 amount, bytes32 id)',
  'event RelayNativeDeposit(address from, uint256 amount, bytes32 id)',
]);
const checkoutEventsAbi = parseAbi([
  'event CheckoutReceipt(bytes32 indexed orderHash, bytes32 indexed relayRequestId, address indexed payer, uint256 amountIn, uint256 fee)',
]);
type TxView = { from: `0x${string}`; to: `0x${string}` | null; value: bigint; input: Hex; chainId?: number };
type ReceiptView = {
  status: 'success' | 'reverted';
  logs: Log<bigint, number, false>[];
  blockNumber: bigint;
};
export type ChainQuery = {
  address: string | readonly string[];
  topics: readonly (Hex | readonly Hex[] | null)[];
  fromBlock: bigint;
  toBlock: bigint;
};
export type ChainReader = {
  getTransactionReceipt(a: { hash: Hex }): Promise<ReceiptView>;
  getTransaction(a: { hash: Hex }): Promise<TxView>;
  getBlockNumber(): Promise<bigint>;
  getLogs(q: ChainQuery): Promise<Log<bigint, number, false>[]>;
};

const lowerHex = (s: string) => s.toLowerCase() as Hex;

export const logs = {
  transfer: (token: string, from: string, to: string, value: bigint): LogSpec => ({
    address: token,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: 'Transfer',
      args: { from: from as Hex, to: to as Hex },
    }) as Hex[],
    data: encodeAbiParameters([{ type: 'uint256' }], [value]),
  }),
  /** RelayErc20Deposit: no field indexed; data = depositor, token, amount, id. */
  deposit: (depository: string, depositor: string, token: string, amount: bigint, id: string): LogSpec => ({
    address: depository,
    topics: encodeEventTopics({ abi: depositoryEventsAbi, eventName: 'RelayErc20Deposit' }) as Hex[],
    data: encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
      [depositor as Hex, token as Hex, amount, id as Hex],
    ),
  }),
  /** RelayNativeDeposit: no field indexed; data = depositor, amount, id. */
  nativeDeposit: (depository: string, depositor: string, amount: bigint, id: string): LogSpec => ({
    address: depository,
    topics: encodeEventTopics({ abi: depositoryEventsAbi, eventName: 'RelayNativeDeposit' }) as Hex[],
    data: encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }],
      [depositor as Hex, amount, id as Hex],
    ),
  }),
  checkoutReceipt: (
    checkout: string,
    a: { orderHash: string; relayRequestId: string; payer: string; amountIn: bigint; fee: bigint },
  ): LogSpec => ({
    address: checkout,
    topics: encodeEventTopics({
      abi: checkoutEventsAbi,
      eventName: 'CheckoutReceipt',
      args: { orderHash: a.orderHash as Hex, relayRequestId: a.relayRequestId as Hex, payer: a.payer as Hex },
    }) as Hex[],
    data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [a.amountIn, a.fee]),
  }),
};

type Mined = { tx: TxView; receipt: ReceiptView };

export class FakeChain {
  block = 1_000n;
  readonly mined = new Map<string, Mined>();
  private seq = 0;
  /** eth_getLogs calls served (the property test counts them). */
  logQueries = 0;
  /** When set, eth_getLogs fails (an RPC outage). */
  logsDown = false;

  constructor(
    public readonly chainId = 4663,
    private readonly seed = 'chain',
  ) {}

  /** Mines one transaction in a new block. Returns its hash. */
  send(t: {
    from: string;
    to: string;
    value?: bigint;
    input?: Hex;
    logs?: LogSpec[];
    status?: 'success' | 'reverted';
    chainId?: number;
  }): Hex {
    this.seq += 1;
    this.block += 1n;
    const hash = keccak256(toHex(`${this.seed}:tx:${this.seq}`));
    const blockHash = keccak256(toHex(`${this.seed}:block:${this.block}`));
    const status = t.status ?? 'success';
    const built: Log<bigint, number, false>[] =
      status === 'success'
        ? (t.logs ?? []).map((l, i) => ({
            address: lowerHex(l.address),
            topics: l.topics as [Hex, ...Hex[]],
            data: l.data,
            blockHash,
            blockNumber: this.block,
            logIndex: i,
            transactionHash: hash,
            transactionIndex: 0,
            removed: false,
          }))
        : [];
    this.mined.set(hash, {
      tx: {
        from: lowerHex(t.from) as `0x${string}`,
        to: lowerHex(t.to) as `0x${string}`,
        value: t.value ?? 0n,
        input: t.input ?? '0x',
        chainId: t.chainId ?? this.chainId,
      },
      receipt: { status, logs: built, blockNumber: this.block },
    });
    return hash;
  }

  /** Advances the head without transactions (time passing). */
  mine(n = 1n): void {
    this.block += n;
  }

  reader(): ChainReader {
    return {
      getTransactionReceipt: async ({ hash }) => {
        const m = this.mined.get(hash.toLowerCase());
        if (!m) throw new Error('TransactionReceiptNotFoundError');
        return m.receipt;
      },
      getTransaction: async ({ hash }) => {
        const m = this.mined.get(hash.toLowerCase());
        if (!m) throw new Error('TransactionNotFoundError');
        return m.tx;
      },
      getBlockNumber: async () => this.block,
      getLogs: async (q: ChainQuery) => {
        if (this.logsDown) throw new Error('rpc down');
        this.logQueries += 1;
        const addresses = (Array.isArray(q.address) ? q.address : [q.address]).map((a) => a.toLowerCase());
        const out: Log<bigint, number, false>[] = [];
        for (const m of this.mined.values())
          for (const l of m.receipt.logs) {
            if (l.blockNumber < q.fromBlock || l.blockNumber > q.toBlock) continue;
            if (!addresses.includes(l.address.toLowerCase())) continue;
            const ok = q.topics.every((want, i) => {
              if (want === null || want === undefined) return true;
              const have = l.topics[i]?.toLowerCase();
              return (Array.isArray(want) ? want : [want]).some((w) => w.toLowerCase() === have);
            });
            if (ok) out.push(l);
          }
        return out;
      },
    };
  }
}

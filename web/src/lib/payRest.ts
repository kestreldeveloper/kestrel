import {
  decodeFunctionData,
  erc20Abi,
  type Hex,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
} from "viem";
import type { PublicClient } from "viem";
import { getPublicClient } from "wagmi/actions";
import type { Call } from "./decode";
import { listEntries, type PayEntry } from "./payJournal";
import { wagmiConfig } from "./wagmi";

// A deposit that was found on chain (payProof.ts) may have been made from another browser of the same wallet, and that
// one goes on with the fee itself. This journal knows nothing of it, and the server only says so once it has matched
// the whole payment. So before the fee of such a payment is asked for, the chain has to show that it is not there.

export const depositAbi = parseAbi([
  "function depositErc20(address depositor, address token, uint256 amount, bytes32 id)",
  "function depositNative(address depositor, bytes32 id)",
  "event RelayErc20Deposit(address from, address token, uint256 amount, bytes32 id)",
  "event RelayNativeDeposit(address from, uint256 amount, bytes32 id)",
]);
export const TRANSFER = erc20Abi.find((x) => x.type === "event" && x.name === "Transfer")!;
/** The longest range asked of the public RPC (over two hours). An order still waiting for its payment is younger. */
export const MAX_BLOCKS = 100_000;
export const MAX_CANDIDATES = 10;

export const chainClient = (chainId: number) =>
  getPublicClient(wagmiConfig, { chainId: chainId as never }) as PublicClient | undefined;

/** no: the fee was not paid since the deposit. maybe: something was sent that can be it. unknown: it cannot be told. */
export type FeeSeen = "no" | "maybe" | "unknown";

/** Looks for the fee (call `i`) of a payment whose deposit was found on chain. Never throws. */
export async function feeSeen(e: PayEntry, i: number, calls: Call[]): Promise<FeeSeen> {
  try {
    return await look(e, i, calls);
  } catch {
    return "unknown";
  }
}

async function look(e: PayEntry, i: number, calls: Call[]): Promise<FeeSeen> {
  const client = chainClient(e.chainId);
  const d = e.kinds.indexOf("deposit");
  const hash = e.steps.find((s) => s.i === d)?.hash;
  const [depository, fee] = [calls[d]?.to, calls[i]];
  if (!client || !hash || !depository || !fee) return "unknown";
  const address = e.account as Hex;
  const [tx, mined, all] = await Promise.all([
    client.getTransaction({ hash }),
    client.getTransactionCount({ address, blockTag: "latest" }),
    client.getTransactionCount({ address, blockTag: "pending" }),
  ]);
  // something of this wallet is on its way: what it is shows once it is on chain
  if (all !== mined) return "unknown";
  if (fee.data === "0x") {
    // a plain ETH transfer leaves no log, so only a wallet that sent nothing at all since the deposit is certain
    if (!isAddressEqual(tx.from, address) || mined <= tx.nonce) return "unknown";
    const alone = !!tx.to && isAddressEqual(tx.to, depository);
    return alone && mined === tx.nonce + 1 ? "no" : "maybe";
  }
  const call = decodeFunctionData({ abi: erc20Abi, data: fee.data });
  if (call.functionName !== "transfer") return "unknown";
  const [to, amount] = call.args;
  const { blockNumber } = await client.getTransactionReceipt({ hash });
  const { number } = await client.getBlock();
  if (number < blockNumber || number - blockNumber > MAX_BLOCKS) return "unknown";
  const logs = await client.getLogs({
    address: fee.to,
    event: TRANSFER,
    args: { from: address, to },
    strict: true,
    fromBlock: blockNumber,
    toBlock: number,
  });
  // the fee of another payment of this browser is not this one's
  const others = new Set(
    listEntries()
      .filter((x) => x.id !== e.id)
      .flatMap((x) => x.steps.map((s) => s.hash?.toLowerCase())),
  );
  const same = new Set(
    logs.filter((l) => l.args.value === amount).map((l) => l.transactionHash.toLowerCase() as Hex),
  );
  const open = [...same].filter((h) => !others.has(h));
  if (open.length > MAX_CANDIDATES) return "maybe";
  for (const h of open) {
    if (h === hash.toLowerCase()) return "maybe";
    // sent together with another deposit, it is the fee of that one: the server counts it so as well
    const r = await client.getTransactionReceipt({ hash: h });
    const deposits = parseEventLogs({
      abi: depositAbi,
      logs: r.logs.filter((l) => isAddressEqual(l.address, depository)),
    });
    if (deposits.length === 0) return "maybe";
  }
  return "no";
}

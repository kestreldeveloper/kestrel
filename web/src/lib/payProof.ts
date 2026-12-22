import {
  decodeFunctionData,
  erc20Abi,
  type Hex,
  isAddressEqual,
  parseEventLogs,
  type TransactionReceipt,
} from "viem";
import type { ApiCall } from "./api";
import { type Call, callsFromWire } from "./decode";
import { type PayEntry, readEntry, setStep, stepOf } from "./payJournal";
import { callsDigest } from "./paySend";
import { chainClient, depositAbi, MAX_BLOCKS, MAX_CANDIDATES, TRANSFER } from "./payRest";

// A page that was refreshed while the wallet's deposit prompt was open never hears the transaction hash. The deposit is
// then looked for on chain, by the same facts the server matches a payment with (app/src/modules/orders/attribution.ts).
// Only a deposit that was found changes the journal. Nothing found proves nothing: a node can be behind, refuse the
// range or fail, and the wallet can still be asking. The step then stays as it was, and is never offered again.

const NATIVE = depositAbi.find((x) => x.type === "event" && x.name === "RelayNativeDeposit")!;

/** Above the measured 8 to 10 blocks a second: too many blocks only cost a longer search, too few could miss it. */
const BLOCKS_PER_SEC = 12;
const SPARE_BLOCKS = 600;
/** Block times are whole seconds and may trail the clock a little. */
const SLACK_SEC = 3;

type Deposit = { depository: Hex; payer: Hex; token: Hex | null; amount: bigint; id: Hex };

/** The deposit a call makes; null when it is not one. */
function depositOf(c: Call): Deposit | null {
  try {
    const d = decodeFunctionData({ abi: depositAbi, data: c.data });
    const depository = c.to;
    if (d.functionName === "depositNative")
      return { depository, payer: d.args[0], token: null, amount: c.value, id: d.args[1] };
    return { depository, payer: d.args[0], token: d.args[1], amount: d.args[2], id: d.args[3] };
  } catch {
    return null;
  }
}

/** The transaction made exactly this deposit, with the payer's own money: anyone can name another wallet in a deposit. */
function paidIn(r: TransactionReceipt, x: Deposit): boolean {
  if (r.status !== "success") return false;
  const all = parseEventLogs({
    abi: depositAbi,
    logs: r.logs.filter((l) => isAddressEqual(l.address, x.depository)),
  });
  return all.some((e) => {
    const token = e.eventName === "RelayErc20Deposit" ? e.args.token : null;
    if (
      e.args.id.toLowerCase() !== x.id.toLowerCase() ||
      !isAddressEqual(e.args.from, x.payer) ||
      e.args.amount !== x.amount ||
      token?.toLowerCase() !== x.token?.toLowerCase()
    )
      return false;
    if (x.token === null) return isAddressEqual(r.from, x.payer);
    // the depository's pull for this deposit: after its previous deposit of the same transaction, before this one
    const after = Math.max(-1, ...all.map((d) => d.logIndex).filter((i) => i < e.logIndex));
    const paid = parseEventLogs({
      abi: erc20Abi,
      eventName: "Transfer",
      logs: r.logs.filter((l) => isAddressEqual(l.address, x.token as Hex)),
    });
    return paid.some(
      (t) =>
        t.logIndex > after &&
        t.logIndex < e.logIndex &&
        isAddressEqual(t.args.from, x.payer) &&
        isAddressEqual(t.args.to, x.depository) &&
        t.args.value === x.amount,
    );
  });
}

/** The hash of the deposit's transaction, made since the payment was started; null when none is seen. */
async function findDeposit(chainId: number, at: number, x: Deposit): Promise<Hex | null> {
  const client = chainClient(chainId);
  if (!client) return null;
  const head = await client.getBlock();
  // the time that passed is measured on this computer, the moment itself on the chain: its clock may be off
  const ago = (Date.now() - at) / 1000;
  const since = Number(head.timestamp) - ago - SLACK_SEC;
  const blocks = BigInt(
    Math.min(MAX_BLOCKS, Math.ceil(Math.max(0, ago) * BLOCKS_PER_SEC) + SPARE_BLOCKS),
  );
  const range = {
    fromBlock: head.number > blocks ? head.number - blocks : 0n,
    toBlock: head.number,
  };
  // a token transfer names the payer in an indexed field, the deposit event does not: that keeps the answer small
  const logs =
    x.token === null
      ? (
          await client.getLogs({ address: x.depository, event: NATIVE, strict: true, ...range })
        ).filter((l) => l.args.id.toLowerCase() === x.id.toLowerCase())
      : (
          await client.getLogs({
            address: x.token,
            event: TRANSFER,
            args: { from: x.payer, to: x.depository },
            strict: true,
            ...range,
          })
        ).filter((l) => l.args.value === x.amount);
  for (const hash of [...new Set(logs.map((l) => l.transactionHash))].slice(-MAX_CANDIDATES)) {
    const r = await client.getTransactionReceipt({ hash });
    if (!paidIn(r, x)) continue;
    // one from before is another payment of this order (another device), which goes on with the rest itself
    const block = await client.getBlock({ blockNumber: r.blockNumber });
    if (Number(block.timestamp) >= since) return r.transactionHash;
  }
  return null;
}

/**
 * Looks on chain for a deposit the wallet was asked for and never answered about, and writes it down as confirmed when
 * it is there, so that only what is left (the fee) is asked for. `calls` are the order's calls as the server has them:
 * they count only when they are the very calls the wallet was asked for. Never throws, and never undoes a step.
 * A wallet batch and the contract payment hold the fee as well, so nothing is left to ask for once they are sent.
 */
export async function proveDeposit(id: string, calls: ApiCall[]): Promise<PayEntry | null> {
  const e = readEntry(id);
  const i = e?.steps.find((s) => s.state === "prompted" && e.kinds[s.i] === "deposit")?.i;
  if (!e || e.mode !== "single" || e.settled || i === undefined) return e;
  try {
    const wire = callsFromWire(calls);
    if (callsDigest(e.chainId, e.account, wire) !== e.digest) return e;
    const x = wire[i] && depositOf(wire[i]);
    if (!x || !isAddressEqual(x.payer, e.account as Hex)) return e;
    const hash = await findDeposit(e.chainId, e.at, x);
    // the wallet may have answered meanwhile, here or in another tab: its word stays
    if (hash && stepOf(readEntry(id), i)?.state === "prompted")
      setStep(e, { i, state: "confirmed", hash, found: true }, "prompted");
  } catch {
    // not known now: the next check looks again
  }
  return readEntry(id);
}

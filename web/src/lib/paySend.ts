import { type Hex, keccak256, toHex } from "viem";
import {
  getAccount,
  getCallsStatus,
  getTransactionReceipt,
  sendCalls,
  sendTransaction,
  waitForCallsStatus,
  waitForTransactionReceipt,
} from "wagmi/actions";
import { ApiError, api, type Checkout } from "./api";
import type { Call } from "./decode";
import { orderSeen } from "./orderSeen";
import {
  claimStep,
  dropStep,
  type Held,
  moneyMayHaveMoved,
  movesMoney,
  type PayEntry,
  type PayKind,
  type PayMode,
  type PaySeed,
  readEntry,
  setStep,
  settleEntry,
  type StepKind,
  stepOf,
} from "./payJournal";
import { feeSeen } from "./payRest";
import { wagmiConfig } from "./wagmi";

// Asks the wallet for a payment and waits for it, writing every step to the journal first (payJournal.ts). Each way it
// can stop says whether anything may have been sent: only a payment that certainly was not sent may be asked for again.

/** Which payment this is, as the journal keeps it. */
export type PayRef = { id: string; kind: PayKind; card?: string; amount?: string };

/** How long one wait lasts before the page says "still waiting". It is not a failure: nothing is given up. */
export const WAIT_MS = 120_000;

/**
 * The payment stopped. `outcome`:
 * nothing: no payment left the wallet, so it may be tried again;
 * partly: some of it was sent, and it goes on from the first call that was not;
 * waiting: it was sent and is not on chain yet;
 * unknown: the wallet was asked and did not say whether it sent it.
 */
export class PayStopped extends Error {
  constructor(
    message: string,
    public readonly outcome: "nothing" | "partly" | "waiting" | "unknown",
  ) {
    super(message);
    this.name = "PayStopped";
  }
}

export const STILL_WAITING =
  "Still waiting: this payment was sent from your wallet and is not on chain yet. A wallet with several signers sends it once all of them have signed. Do not pay again; check the status instead.";
export const UNKNOWN_ANSWER =
  "Your wallet did not say whether the payment was sent. Check your wallet and the order before paying again.";

export const TAKEN =
  "This order already has a payment or has closed, so your wallet was not asked. Do not pay for it again.";

export const REST_MAYBE =
  "Your wallet has sent something since the deposit that may be the rest of this payment, so it was not asked again. Check the status. If the order stays open, contact support with this order id.";
export const REST_UNKNOWN =
  "The chain could not be read for the rest of this payment, so your wallet was not asked. Try again in a moment.";

/** How long the order may take to be read again before the wallet is asked. */
export const READ_MS = 10_000;
/** The answer, or the usual error when it does not come in time: a server can take the request and never answer. */
export async function inTime<T>(answer: Promise<T>): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => {
    t = setTimeout(
      () =>
        no(
          new ApiError(
            "The Kestrel API cannot be reached in time, so your wallet was not asked. Try again in a moment.",
            0,
            "OFFLINE",
          ),
        ),
      READ_MS,
    );
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(t);
  }
}

type WalletErr = { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };

function* causes(e: unknown): Generator<WalletErr> {
  let x = e as WalletErr | null | undefined;
  for (let n = 0; x && typeof x === "object" && n < 10; n++) {
    yield x;
    x = x.cause as WalletErr | undefined;
  }
}

/** The person said no in the wallet. "Rejected" alone is not enough: a node also rejects a transaction. */
export function isDeclined(e: unknown): boolean {
  for (const x of causes(e))
    if (
      x.code === 4001 ||
      x.code === 5000 ||
      x.code === 5750 ||
      x.name === "UserRejectedRequestError" ||
      /\buser (rejected|denied|declined|cancell?ed)\b/i.test(String(x.message ?? ""))
    )
      return true;
  return false;
}

// Answers a wallet gives instead of sending: not connected, wrong chain, method, capability or parameters not taken,
// or not enough funds. Anything else (a lost connection, an internal error) may come after the payment went out.
const REFUSED_CODES = new Set<unknown>([
  4100, 4200, 5700, 5710, 5730, 5740, 5760, -32601, -32602, 4902,
]);
const REFUSED_NAMES = new Set<unknown>([
  "ConnectorNotConnectedError",
  "ConnectorAccountNotFoundError",
  "ConnectorChainMismatchError",
  "ConnectorUnavailableReconnectingError",
  "ChainMismatchError",
  "InsufficientFundsError",
]);
export function wasNotSent(e: unknown): boolean {
  if (isDeclined(e)) return true;
  for (const x of causes(e))
    if (REFUSED_CODES.has(x.code) || REFUSED_NAMES.has(x.name)) return true;
  return false;
}

export const callsDigest = (chainId: number, account: string, calls: Call[]): string =>
  keccak256(
    toHex(
      JSON.stringify([
        chainId,
        account.toLowerCase(),
        calls.map((c) => [c.to.toLowerCase(), c.data.toLowerCase(), c.value.toString()]),
      ]),
    ),
  );

export function seedFor(
  ref: PayRef,
  o: { account: string; chainId: number; mode: PayMode; calls: Call[]; kinds: StepKind[] },
): PaySeed {
  return {
    ...ref,
    chainId: o.chainId,
    account: o.account,
    connector: getAccount(wagmiConfig).connector?.id,
    mode: o.mode,
    digest: callsDigest(o.chainId, o.account, o.calls),
    kinds: o.kinds,
  };
}

/** The payment already started for this id, when it may have been sent. */
export const startedPayment = (id: string): PayEntry | null => {
  const e = readEntry(id);
  return e && moneyMayHaveMoved(e) ? e : null;
};

/** Refuses to go on with a payment that was started from another wallet or with other calls. */
function mustMatch(seed: PaySeed): void {
  const e = startedPayment(seed.id);
  if (!e || (e.mode === seed.mode && e.digest === seed.digest)) return;
  if (e.mode !== "unknown" && e.account.toLowerCase() !== seed.account.toLowerCase())
    throw new PayStopped(
      `This payment was started from the wallet ${e.account}. Switch to it to go on. Do not pay again from this one.`,
      "unknown",
    );
  throw new PayStopped(UNKNOWN_ANSWER, "unknown");
}

const left = (id: string): "partly" | "nothing" => (startedPayment(id) ? "partly" : "nothing");
const NEXT = {
  partly:
    " Part of this payment was already sent, so do not start over: continue it, and only what is left will be asked for.",
  nothing: " No payment was sent. You can try again.",
};
/** The call certainly did not go through: forget it, and say what that leaves. */
function notSent(seed: PaySeed, i: number, was: Held, why: string): PayStopped {
  dropStep(seed, i, was);
  const outcome = left(seed.id);
  return new PayStopped(why + NEXT[outcome], outcome);
}

const messageOf = (e: unknown): string => {
  const x = e as { shortMessage?: string; message?: string } | null;
  return x?.shortMessage ?? x?.message ?? "The wallet returned an error.";
};
const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

/** Refuses a payment this browser has settled, whichever tab did it. */
export function refuseSettled(id: string): void {
  if (readEntry(id)?.settled) throw new PayStopped(TAKEN, "unknown");
}

/**
 * Reads the order again: what is on screen can be old, and another tab, browser or person may have paid it since. An
 * order that cannot be read is not put to the wallet. A batch is read again by its page, which holds the sign-in; a
 * top-up from another chain is made for the one page that asked for it, so the journal alone speaks for it.
 */
async function mustBeOpen(seed: PaySeed): Promise<void> {
  const { id, kind } = seed;
  if (kind !== "order" && kind !== "load") return;
  let o: Checkout | "gone";
  try {
    o = await inTime(api.checkout(id));
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) throw e;
    o = "gone";
  }
  const seen = orderSeen(o);
  if (seen === "open") return;
  if (seen === null) throw new Error("The order could not be read, so your wallet was not asked.");
  // written down also when this browser never paid it, so that no page here goes on offering it. An order that closed
  // on a payment another tab sent meanwhile keeps its box, which says what to do about the money.
  if (seen === "seen") settleEntry(id, seed);
  else if (o !== "gone" && !startedPayment(id)) settleEntry(id, seed, "closed");
  throw new PayStopped(TAKEN, "unknown");
}

/**
 * Opens one wallet prompt. Every payment of this site goes through here, so this is where a second payment of the same
 * order is stopped: not when it is settled, not when the server says it is no longer open, not when this call was asked
 * for before. The order is read again for the rest of a payment as well (the fee): another browser of the same wallet
 * may have paid it, and this journal does not know. `before` is what else has to be looked up. `check` (the decode and
 * the price lock) runs after that, with nothing awaited between it, the record in the journal and the prompt. `step` is what the page says while the prompt is open, and only then.
 */
export async function ask<T>(
  seed: PaySeed,
  i: number,
  o: {
    step: string;
    onStep: (s: string) => void;
    before?: () => Promise<void>;
    check: () => void;
    prompt: () => Promise<T>;
  },
): Promise<T> {
  refuseSettled(seed.id);
  o.onStep("Checking the order");
  await mustBeOpen(seed);
  await o.before?.();
  refuseSettled(seed.id);
  o.check();
  o.onStep(o.step);
  if (!claimStep(seed, i)) throw new PayStopped(UNKNOWN_ANSWER, "unknown");
  try {
    return await o.prompt();
  } catch (e) {
    if (isDeclined(e))
      throw notSent(seed, i, "prompted", "You declined the request in your wallet.");
    if (wasNotSent(e)) throw notSent(seed, i, "prompted", sentence(messageOf(e)));
    if (!movesMoney(seed.kinds[i]))
      throw new PayStopped(sentence(messageOf(e)) + NEXT[left(seed.id)], left(seed.id));
    throw new PayStopped(UNKNOWN_ANSWER, "unknown");
  }
}

// ---------------------------------------------------------------- one transaction

type Receipt = { status: "success" | "reverted"; transactionHash: Hex };
type Replaced = { reason: "cancelled" | "replaced" | "repriced"; transaction: { hash: Hex } };

/** Waits for the transaction of call `i`; returns the hash that is on chain (a sped-up one has another hash). */
export async function waitForStep(
  seed: PaySeed,
  i: number,
  hash: Hex,
  onSent: () => void = () => undefined,
): Promise<Hex> {
  const chainId = seed.chainId as never;
  let replaced: Replaced | undefined;
  let receipt: Receipt | null;
  try {
    receipt = await waitForTransactionReceipt(wagmiConfig, {
      hash,
      chainId,
      timeout: WAIT_MS,
      onReplaced: (r) => {
        replaced = r as Replaced;
      },
    });
  } catch {
    // it throws for a revert, for a slow chain and for a failed read alike: the receipt itself tells them apart
    receipt = await readReceipt(replaced?.transaction.hash ?? hash, seed.chainId);
  }
  const r = replaced as Replaced | undefined;
  if (r?.reason === "cancelled")
    throw notSent(seed, i, hash, "You cancelled the transaction in your wallet.");
  if (r?.reason === "replaced") {
    // another transaction took its place, and what that one did is not known here
    setStep(seed, { i, state: "prompted" }, hash);
    throw new PayStopped(UNKNOWN_ANSWER, "unknown");
  }
  const now = r?.transaction.hash ?? hash;
  if (now !== hash) {
    setStep(seed, { i, state: "sent", hash: now }, hash);
    onSent();
  }
  if (!receipt) throw new PayStopped(STILL_WAITING, "waiting");
  if (receipt.status === "reverted")
    throw notSent(seed, i, now, "The transaction failed on chain, so it moved no money.");
  setStep(seed, { i, state: "confirmed", hash: now }, now);
  return now;
}

async function readReceipt(hash: Hex, chainId: number): Promise<Receipt | null> {
  try {
    return await getTransactionReceipt(wagmiConfig, { hash, chainId: chainId as never });
  } catch {
    return null;
  }
}

/** The rest of a payment whose deposit was found on chain is only asked for when the chain shows that it is missing. */
async function restIsOwed(seed: PaySeed, i: number, calls: Call[]): Promise<void> {
  const e = readEntry(seed.id);
  if (!e?.steps.some((s) => s.found)) return;
  const fee = await inTime(feeSeen(e, i, calls));
  if (fee !== "no") throw new PayStopped(fee === "maybe" ? REST_MAYBE : REST_UNKNOWN, "partly");
}

/** Sends the calls one at a time, from the first one that was not sent yet. Returns every hash, in call order. */
export async function sendOneByOne(o: {
  seed: PaySeed;
  calls: Call[];
  /** Runs before every prompt; `sent` is true once a payment of this order has left the wallet. */
  check: (i: number, sent: boolean) => void;
  onStep: (s: string) => void;
  /** Called whenever a hash of this payment becomes known. */
  onSent: () => void;
}): Promise<Hex[]> {
  const { seed, calls } = o;
  mustMatch(seed);
  const hashes: Hex[] = [];
  for (const [i, c] of calls.entries()) {
    const e = readEntry(seed.id);
    const had = e && e.mode === seed.mode && e.digest === seed.digest ? stepOf(e, i) : undefined;
    let hash = had?.hash;
    if (had?.state === "confirmed" && hash) {
      hashes.push(hash);
      continue;
    }
    if (!hash) {
      hash = await ask(seed, i, {
        step: `Confirm transaction ${i + 1} of ${calls.length} in your wallet`,
        onStep: o.onStep,
        before: () => restIsOwed(seed, i, calls),
        check: () => o.check(i, startedPayment(seed.id) !== null),
        prompt: () =>
          sendTransaction(wagmiConfig, {
            account: seed.account as Hex,
            chainId: seed.chainId as never,
            to: c.to,
            data: c.data === "0x" ? undefined : c.data,
            value: c.value,
          }),
      });
      setStep(seed, { i, state: "sent", hash });
      o.onSent();
    }
    o.onStep(`Waiting for transaction ${i + 1} of ${calls.length}`);
    hashes.push(await waitForStep(seed, i, hash, o.onSent));
  }
  return hashes;
}

// ---------------------------------------------------------------- one atomic batch

type CallsStatus = {
  status?: string;
  statusCode?: number;
  receipts?: { status?: string; transactionHash: Hex }[];
};

/**
 * The connected wallet, when it is the one that was asked for this payment. Only that wallet knows its batch ids: what
 * another one says of them ("failed", "never seen") must not erase a payment that was sent.
 */
function walletOf(e: PaySeed) {
  const { address, connector } = getAccount(wagmiConfig);
  return connector &&
    connector.id === e.connector &&
    address?.toLowerCase() === e.account.toLowerCase()
    ? connector
    : null;
}

/** A batch of this payment is still open and the connected wallet is not the one that can be asked about it. */
export function sentByOther(e: PayEntry): boolean {
  if (!e.steps.some((s) => s.state === "sent" && s.batchId) || walletOf(e)) return false;
  // an entry from before the connector was kept: with its account connected there is nothing better to connect
  const { address } = getAccount(wagmiConfig);
  return e.connector !== undefined || address?.toLowerCase() !== e.account.toLowerCase();
}

/** What the wallet says of a batch: on chain, certainly not, or not known (yet). */
export function batchResult(s: CallsStatus): "confirmed" | "failed" | "waiting" | "unknown" {
  const receipts = s.receipts ?? [];
  if (s.status === "success") {
    if (receipts.every((r) => r.status !== "reverted")) return "confirmed";
    return receipts.every((r) => r.status === "reverted") ? "failed" : "unknown";
  }
  if (s.status === "failure") {
    // EIP-5792: 4xx never reached the chain and will not be retried, 5xx reverted completely, 6xx went through in part
    const code = s.statusCode ?? 0;
    return code >= 400 && code < 600 && receipts.every((r) => r.status !== "success")
      ? "failed"
      : "unknown";
  }
  return "waiting";
}

const batchHashes = (s: CallsStatus): Hex[] => [
  ...new Set((s.receipts ?? []).map((r) => r.transactionHash)),
];

/** Sends the calls as one atomic batch, or goes on waiting for the batch already sent. Returns its hashes. */
export async function sendBatch(o: {
  seed: PaySeed;
  calls: Call[];
  check: () => void;
  onStep: (s: string) => void;
  onSent: () => void;
}): Promise<Hex[]> {
  const { seed, calls } = o;
  mustMatch(seed);
  const had = stepOf(startedPayment(seed.id), 0);
  if (had?.state === "confirmed") return had.hash ? [had.hash] : [];
  let id = had?.batchId;
  if (!id) {
    id = (
      await ask(seed, 0, {
        step: "Confirm the batch in your wallet",
        onStep: o.onStep,
        check: o.check,
        prompt: () =>
          sendCalls(wagmiConfig, {
            account: seed.account as Hex,
            chainId: seed.chainId as never,
            calls: calls.map((c) => ({ to: c.to, data: c.data, value: c.value })),
            forceAtomic: true,
          }),
      })
    ).id;
    setStep(seed, { i: 0, state: "sent", batchId: id });
  }
  const connector = walletOf(startedPayment(seed.id) ?? seed);
  if (!connector) throw new PayStopped(STILL_WAITING, "waiting");
  o.onStep("Waiting for the chain to include the batch");
  let status: CallsStatus;
  try {
    status = await waitForCallsStatus(wagmiConfig, { id, connector, timeout: WAIT_MS });
  } catch {
    throw new PayStopped(STILL_WAITING, "waiting");
  }
  return settleBatch(seed, id, status, o.onSent);
}

function settleBatch(seed: PaySeed, batchId: string, s: CallsStatus, onSent: () => void): Hex[] {
  const result = batchResult(s);
  if (result === "failed")
    throw notSent(seed, 0, batchId, "The wallet reports that the batch did not go through.");
  if (result === "waiting") throw new PayStopped(STILL_WAITING, "waiting");
  if (result === "unknown") throw new PayStopped(UNKNOWN_ANSWER, "unknown");
  const hashes = batchHashes(s);
  setStep(seed, { i: 0, state: "confirmed", batchId, hash: hashes.at(-1) }, batchId);
  onSent();
  return hashes;
}

// ---------------------------------------------------------------- asking again later

/**
 * Looks up every call that was sent and is not settled yet, once, without waiting and without opening the wallet.
 * A batch is only asked about while the wallet that sent it is connected. Returns the entry as it then stands; null
 * when it turned out that nothing was sent.
 */
export async function refreshPayment(id: string): Promise<PayEntry | null> {
  const e = readEntry(id);
  if (!e || e.mode === "unknown") return e;
  for (const s of e.steps) {
    if (s.state !== "sent") continue;
    if (s.batchId) {
      const connector = walletOf(e);
      if (!connector) continue;
      try {
        const batchId = s.batchId;
        // an answer that comes later is still written down: for a top-up from another chain there is no other word
        await inTime(
          getCallsStatus(wagmiConfig, { id: batchId, connector }).then((r) =>
            settleBatch(e, batchId, r, () => undefined),
          ),
        );
      } catch {
        // the journal already says what is known; a wallet that does not answer (in time) changes nothing, and must
        // not hold up the word of the server
      }
    } else if (s.hash) {
      const r = await readReceipt(s.hash, e.chainId);
      if (r?.status === "reverted") dropStep(e, s.i, s.hash);
      else if (r) setStep(e, { i: s.i, state: "confirmed", hash: s.hash }, s.hash);
    }
  }
  return readEntry(id);
}

/** The hashes the server is told: the one batch or contract transaction, or the deposit and then the fee. */
export function knownHashes(e: PayEntry | null): Hex[] {
  if (!e) return [];
  const at = (k: StepKind) => stepOf(e, e.kinds.indexOf(k))?.hash;
  return [at("batch"), at("payment"), at("deposit"), at("fee")].filter((h): h is Hex => !!h);
}

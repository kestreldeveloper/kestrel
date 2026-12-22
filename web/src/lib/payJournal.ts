// What the wallet was asked for and what it answered, one entry per payment (a card order, a card load, a bulk batch
// or a top-up from another chain), so a payment that may have been sent is never offered again as a new one.
//
// localStorage, not sessionStorage: a mobile wallet often returns to a NEW tab, and the same order can be open in two
// tabs. Both must see that a prompt was opened, and sessionStorage belongs to one tab. When storage cannot be written
// the entry lives in memory for this tab and the payment's id goes into the address (`?paying=`), so a refresh still
// knows that a payment was started. Storage failing never stops a payment.
//
// An entry holds ids, the chain, the paying address, transaction hashes and the amount of a card load. Never an email,
// a name, card data, a link token or a signature.

export type PayKind = "order" | "load" | "bulk" | "topup";
/** unknown: only the id in the address is left, so nothing is known but that a payment was started. */
export type PayMode = "batch" | "single" | "contract" | "unknown";
export type StepKind = "approve" | "permit" | "deposit" | "fee" | "payment" | "batch";
/** prompted: the wallet was asked and has not answered. sent: it returned a hash or a batch id. confirmed: on chain. */
export type StepState = "prompted" | "sent" | "confirmed";
export type PayStep = {
  /** The call's index in the payment. */
  i: number;
  state: StepState;
  hash?: `0x${string}`;
  /** The wallet's id for a batch (EIP-5792). */
  batchId?: string;
};
export type PayEntry = {
  /** The order, batch or top-up id. */
  id: string;
  kind: PayKind;
  /** A card load: the card order it loads. */
  card?: string;
  /** A card load: the amount asked for, in USD micros. */
  amount?: string;
  chainId: number;
  account: string;
  mode: PayMode;
  /** Fingerprint of the exact calls, so a payment is only continued with the calls it was started with. */
  digest: string;
  /** What each call is, by index. */
  kinds: StepKind[];
  steps: PayStep[];
  at: number;
  /** The buyer chose to go on with a separate payment: the entry stays, but no longer blocks the checkout. */
  aside?: true;
};
export type PaySeed = Omit<PayEntry, "steps" | "at" | "aside">;

const PREFIX = "kestrel.pay.";
const MARKER = "paying";
const KEEP_MS = 30 * 86_400_000;

const memory = new Map<string, PayEntry>();
const listeners = new Set<() => void>();
const changed = () => {
  for (const f of listeners) f();
};

const store = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

const isStep = (s: unknown): s is PayStep => {
  const x = s as PayStep | null;
  return (
    !!x &&
    Number.isInteger(x.i) &&
    ["prompted", "sent", "confirmed"].includes(x.state) &&
    (x.hash === undefined || /^0x[0-9a-fA-F]{64}$/.test(x.hash)) &&
    (x.batchId === undefined || typeof x.batchId === "string")
  );
};

const isEntry = (e: unknown, id: string): e is PayEntry => {
  const x = e as PayEntry | null;
  return (
    !!x &&
    x.id === id &&
    ["order", "load", "bulk", "topup"].includes(x.kind) &&
    ["batch", "single", "contract", "unknown"].includes(x.mode) &&
    typeof x.account === "string" &&
    typeof x.digest === "string" &&
    typeof x.chainId === "number" &&
    typeof x.at === "number" &&
    Array.isArray(x.kinds) &&
    Array.isArray(x.steps) &&
    x.steps.every(isStep)
  );
};

const kindOf = (id: string): PayKind =>
  id.startsWith("top_")
    ? "topup"
    : id.startsWith("bat_")
      ? "bulk"
      : typeof window !== "undefined" && /^\/order\//.test(window.location?.pathname ?? "")
        ? "load"
        : "order";

/** A payment was started, and that is all that is known: it is treated as one that may have been sent. */
const unknownEntry = (id: string): PayEntry => ({
  id,
  kind: kindOf(id),
  chainId: 0,
  account: "",
  mode: "unknown",
  digest: "",
  kinds: ["deposit"],
  steps: [{ i: 0, state: "prompted" }],
  at: 0,
});

const marked = (): string | null => {
  try {
    const id = new URLSearchParams(window.location.search).get(MARKER);
    return id && /^[a-z]+_[0-9A-Za-z]{1,64}$/.test(id) ? id : null;
  } catch {
    return null;
  }
};

function mark(id: string | null): void {
  try {
    const u = new URL(window.location.href);
    if (id === null) u.searchParams.delete(MARKER);
    else u.searchParams.set(MARKER, id);
    window.history.replaceState(window.history.state, "", u);
  } catch {
    // no address to write to: the entry in memory is all there is
  }
}

export function readEntry(id: string): PayEntry | null {
  // the address names a payment whose last step could not be stored: what storage still holds is older than the truth
  if (marked() === id) return memory.get(id) ?? unknownEntry(id);
  let raw: string | null = null;
  try {
    raw = store()?.getItem(PREFIX + id) ?? null;
  } catch {
    raw = null;
  }
  if (raw !== null) {
    try {
      const e: unknown = JSON.parse(raw);
      if (isEntry(e, id)) return e;
    } catch {
      // unreadable: something was started, so it is not treated as nothing
    }
    return memory.get(id) ?? unknownEntry(id);
  }
  return memory.get(id) ?? null;
}

/** Every payment that has not been settled, newest first. Entries older than 30 days are left out. */
export function listEntries(): PayEntry[] {
  const ids = new Set(memory.keys());
  const s = store();
  try {
    for (let n = 0; s && n < s.length; n++) {
      const k = s.key(n);
      if (k?.startsWith(PREFIX)) ids.add(k.slice(PREFIX.length));
    }
  } catch {
    // memory only
  }
  const m = marked();
  if (m) ids.add(m);
  const out: PayEntry[] = [];
  for (const id of ids) {
    const e = readEntry(id);
    if (e && (e.at === 0 || Date.now() - e.at < KEEP_MS)) out.push(e);
  }
  return out.sort((a, b) => b.at - a.at);
}

export function writeEntry(e: PayEntry): void {
  memory.set(e.id, e);
  let kept = false;
  try {
    const s = store();
    const text = JSON.stringify(e);
    s?.setItem(PREFIX + e.id, text);
    kept = s?.getItem(PREFIX + e.id) === text;
  } catch {
    kept = false;
  }
  if (!kept) mark(e.id);
  else if (marked() === e.id) mark(null);
  changed();
}

/** The payment is settled, or it is certain that nothing was sent. */
export function removeEntry(id: string): void {
  const had = memory.delete(id);
  let stored = false;
  try {
    const s = store();
    stored = !!s && s.getItem(PREFIX + id) !== null;
    s?.removeItem(PREFIX + id);
  } catch {
    stored = false;
  }
  const inAddress = marked() === id;
  if (inAddress) mark(null);
  if (had || stored || inAddress) changed();
}

export function subscribe(f: () => void): () => void {
  // another tab settled or changed an entry: its word replaces this tab's copy
  const onStorage = (ev: StorageEvent) => {
    if (!ev.key?.startsWith(PREFIX)) return;
    if (ev.newValue === null) memory.delete(ev.key.slice(PREFIX.length));
    f();
  };
  listeners.add(f);
  if (typeof window !== "undefined") window.addEventListener?.("storage", onStorage);
  return () => {
    listeners.delete(f);
    if (typeof window !== "undefined") window.removeEventListener?.("storage", onStorage);
  };
}

// ---------------------------------------------------------------- steps

/** An approval or a permit signature takes nothing from the wallet by itself, so asking for it twice costs no payment. */
export const movesMoney = (k: StepKind | undefined): boolean => k !== "approve" && k !== "permit";

export const stepOf = (e: PayEntry | null, i: number): PayStep | undefined =>
  e?.steps.find((s) => s.i === i);

export const sameCalls = (e: PayEntry, seed: PaySeed): boolean =>
  e.mode === seed.mode && e.digest === seed.digest;

/** True when a payment left the wallet or may have: such a payment is never offered again. */
export const moneyMayHaveMoved = (e: PayEntry): boolean =>
  e.steps.some((s) => movesMoney(e.kinds[s.i]));

/** Everything that takes money from the wallet is on chain. */
export const allConfirmed = (e: PayEntry): boolean =>
  e.mode !== "unknown" &&
  e.kinds.some(movesMoney) &&
  e.kinds.every((k, i) => !movesMoney(k) || stepOf(e, i)?.state === "confirmed");

/**
 * The first call still to ask for, or null when nothing may be asked: all of it was sent, or a prompt that moves money
 * was opened and its answer is not known.
 */
export function nextCall(e: PayEntry): number | null {
  if (e.mode === "unknown" || e.mode === "batch") return null;
  if (e.mode === "contract") return moneyMayHaveMoved(e) ? null : 0;
  if (e.steps.some((s) => s.state === "prompted" && movesMoney(e.kinds[s.i]))) return null;
  const i = e.kinds.findIndex((_, n) => {
    const s = stepOf(e, n);
    return !s || s.state === "prompted";
  });
  return i < 0 ? null : i;
}

/**
 * Records that the wallet is about to be asked for call `i`. False when that call was already asked for (here or in
 * another tab): the caller must not prompt. Synchronous, and called right before the prompt with nothing awaited in
 * between, so two tabs cannot both pass.
 */
export function claimStep(seed: PaySeed, i: number): boolean {
  const e = readEntry(seed.id);
  if (e && !sameCalls(e, seed)) {
    // other calls, or another way to send them: fine while no payment has left the wallet
    if (moneyMayHaveMoved(e)) return false;
    writeEntry({ ...seed, steps: [], at: Date.now() });
  }
  const s = stepOf(readEntry(seed.id), i);
  if (s && (s.state !== "prompted" || movesMoney(seed.kinds[i]))) return false;
  setStep(seed, { i, state: "prompted" });
  return true;
}

/** Writes a step, whatever became of the stored entry meanwhile. */
export function setStep(seed: PaySeed, step: PayStep): void {
  const old = readEntry(seed.id);
  const e = old && sameCalls(old, seed) ? old : { ...seed, steps: [] as PayStep[], at: Date.now() };
  writeEntry({ ...e, steps: [...e.steps.filter((s) => s.i !== step.i), step] });
}

/** The call was certainly not sent (declined, or failed on chain). An entry with no transaction left is removed. */
export function dropStep(id: string, i: number): void {
  const e = readEntry(id);
  if (!e) return;
  const steps = e.steps.filter((s) => s.i !== i);
  if (steps.some((s) => e.kinds[s.i] !== "permit")) writeEntry({ ...e, steps });
  else removeEntry(id);
}

/** The payment no longer blocks a separate one. It is still never offered again itself. */
export function setAside(id: string): void {
  const e = readEntry(id);
  if (!e) return;
  // with only the id in the address there is no account or hash to keep
  if (e.mode === "unknown") removeEntry(id);
  else writeEntry({ ...e, aside: true });
}

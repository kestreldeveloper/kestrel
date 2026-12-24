// What the wallet was asked for and what it answered, one entry per payment (a card order, a card load, a bulk batch
// or a top-up from another chain), so a payment that may have been sent is never offered again as a new one.
//
// localStorage, not sessionStorage: a mobile wallet often returns to a NEW tab, and the same order can be open in two
// tabs. Both must see that a prompt was opened, and sessionStorage belongs to one tab. When storage cannot be written
// the entry lives in memory for this tab and the payment's id goes into the address (`?paying=`), so a refresh still
// knows that a payment was started. Storage failing never stops a payment.
//
// Known limits. With storage blocked or full, another tab knows nothing of the payment until the server has matched it:
// only then does the order, read again before every first prompt, stop that tab. And storage has no lock between browser
// processes, so two tabs pressed within a few milliseconds of each other could both pass claimStep.
//
// An entry holds ids, the chain, the paying address, the kind of wallet, transaction hashes and the amount of a card
// load. Never an email, a name, card data, a link token or a signature.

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
  /** Found on chain, not heard from the wallet: another browser may have made it, and may be paying the rest. */
  found?: true;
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
  /** The wallet connection that was asked. Missing in entries written before it was kept. */
  connector?: string;
  mode: PayMode;
  /** Fingerprint of the exact calls, so a payment is only continued with the calls it was started with. */
  digest: string;
  /** What each call is, by index. */
  kinds: StepKind[];
  steps: PayStep[];
  at: number;
  /** The buyer chose to go on with a separate payment: the entry stays, but no longer blocks the checkout. */
  aside?: true;
  /** Nothing is left to pay or to check. The entry stays for a while, so that no tab that is behind can offer it again. */
  settled?: true;
  /**
   * Settled, but not because the server has the payment. closed: the order closed, or the buyer put the payment away.
   * unkept: it is on chain, and the server does not know the order. unmatched: it is on chain, the quote is gone, and
   * the server still has not matched it to the order.
   */
  end?: "closed" | "unkept" | "unmatched";
};
export type PaySeed = Omit<PayEntry, "steps" | "at" | "aside" | "settled" | "end">;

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
    (x.connector === undefined || typeof x.connector === "string") &&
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
  const mine = memory.get(id);
  let raw: string | null = null;
  let stored: PayEntry | null = null;
  try {
    raw = store()?.getItem(PREFIX + id) ?? null;
    const e: unknown = raw === null ? null : JSON.parse(raw);
    if (isEntry(e, id)) stored = e;
  } catch {
    // unreadable: something was started, so it is not treated as nothing
  }
  // settled is the last word, whichever copy says it
  if (mine?.settled) return mine;
  if (stored?.settled) return stored;
  // the address names a payment whose last step could not be stored: what storage still holds is older than the truth
  if (marked() === id) return mine ?? unknownEntry(id);
  if (raw !== null) return stored ?? mine ?? unknownEntry(id);
  return mine ?? null;
}

/** This browser wrote the payment down itself. False when only the address (`?paying=`) names it: anyone can link that. */
export function inJournal(id: string): boolean {
  if (memory.has(id)) return true;
  try {
    return (store()?.getItem(PREFIX + id) ?? null) !== null;
  } catch {
    return false;
  }
}

/** Every payment written down, settled ones included, newest first. Entries older than 30 days are left out. */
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

/**
 * Forgets old payments after 30 days, so storage does not grow for ever: settled ones, those set aside, those that are
 * on chain, and those that never got to a payment. Their orders closed long before: a price is locked for minutes, and
 * the order is read again before the wallet is asked. One that may have been sent, with no known end, is kept.
 */
function dropOld(): void {
  const s = store();
  const ids = new Set(memory.keys());
  for (let n = 0; s && n < s.length; n++) {
    const k = s.key(n);
    if (k?.startsWith(PREFIX)) ids.add(k.slice(PREFIX.length));
  }
  for (const id of ids) {
    const e = readEntry(id);
    if (!e || Date.now() - e.at < KEEP_MS) continue;
    if (!e.settled && !e.aside && !allConfirmed(e) && moneyMayHaveMoved(e)) continue;
    memory.delete(id);
    s?.removeItem(PREFIX + id);
  }
}

export function writeEntry(e: PayEntry): void {
  try {
    dropOld();
  } catch {
    // storage cannot be read or written: nothing to clean
  }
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
  // an address that only says "a payment was started" is not needed for one that is settled or was set aside
  if (!kept && !e.settled && !(e.aside && e.mode === "unknown")) mark(e.id);
  else if (marked() === e.id) mark(null);
  changed();
}

/** Only when it is certain that nothing was sent: the payment can then be asked for again. Otherwise: settleEntry. */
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

/**
 * Nothing is left to do for this payment: the server has seen it, its order closed, or the buyer put it away. An order
 * takes one payment ever, so its entry is kept as the reason never to ask any wallet for it again, in any tab. With a
 * `seed` that also goes for an order this browser never paid itself. `end` says why, when the server does not have it.
 */
export function settleEntry(id: string, seed?: PaySeed, end?: PayEntry["end"]): void {
  const e = readEntry(id) ?? (seed ? { ...seed, steps: [], at: 0 } : null);
  if (e && !e.settled) writeEntry({ ...e, at: Date.now(), settled: true, ...(end ? { end } : {}) });
}

export function subscribe(f: () => void): () => void {
  // another tab settled or changed an entry: its word replaces this tab's copy
  const onStorage = (ev: StorageEvent) => {
    if (!ev.key?.startsWith(PREFIX)) return;
    const id = ev.key.slice(PREFIX.length);
    if (ev.newValue === null && !memory.get(id)?.settled) memory.delete(id);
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
 * another tab), or the payment is settled: the caller must not prompt. Synchronous, and called right before the prompt
 * with nothing awaited in between.
 */
export function claimStep(seed: PaySeed, i: number): boolean {
  const e = readEntry(seed.id);
  if (e?.settled) return false;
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

/** What a step must still hold for a late answer to count: the hash or batch id that was looked up, or an open prompt. */
export type Held = "prompted" | (string & {});
const holds = (s: PayStep, was: Held): boolean =>
  was === "prompted" ? s.state === "prompted" : s.hash === was || s.batchId === was;

/**
 * Writes a step. Another tab may have changed the entry since this one last looked, and what it wrote of a payment that
 * may have been sent is never lost:
 * a looked-up result (`was`: the hash or batch id it is about) only counts for the step that still holds it;
 * the wallet's answer about a transaction that was found on chain before it came (payProof.ts) says nothing new;
 * an approval or permit answered late leaves the other tab's payment alone;
 * a second payment that did leave the wallet is written next to the first, as an entry nothing more is asked for.
 */
export function setStep(seed: PaySeed, step: PayStep, was?: Held): void {
  const old = readEntry(seed.id);
  const moves = movesMoney(seed.kinds[step.i]);
  const same = !!old && sameCalls(old, seed);
  const now = same ? stepOf(old, step.i) : undefined;
  if (old && !same && (old.settled || moneyMayHaveMoved(old))) {
    if (moves && was === undefined) writeEntry(both(old, seed, step));
    return;
  }
  if (now && was !== undefined && !holds(now, was)) return;
  if (now && was === undefined && now.state !== "prompted") {
    if (moves && step.hash && step.hash.toLowerCase() === now.hash?.toLowerCase()) return;
    if (moves) return writeEntry(both(old as PayEntry, seed, step));
    if (now.state === "confirmed") return;
  }
  const e: PayEntry = same ? old : { ...seed, steps: [], at: Date.now() };
  const next = now?.found && now.hash === step.hash ? { ...step, found: now.found } : step;
  writeEntry({ ...e, steps: [...e.steps.filter((s) => s.i !== step.i), next] });
}

/** Two payments of one id: every step and hash of both is kept, and neither is continued or offered again. */
function both(old: PayEntry, seed: PaySeed, step: PayStep): PayEntry {
  const { aside: _, ...rest } = old;
  return {
    ...rest,
    at: Date.now(),
    mode: "unknown",
    kinds: [...old.kinds, seed.kinds[step.i]],
    steps: [...old.steps, { ...step, i: old.kinds.length }],
  };
}

/**
 * Call `i` was certainly not sent (declined, or failed on chain). `was` is what failed: a step that holds anything else
 * by now, or belongs to other calls, is another payment and stays. An entry with no transaction left is removed.
 */
export function dropStep(seed: PaySeed, i: number, was: Held): void {
  const e = readEntry(seed.id);
  if (!e || e.settled || !sameCalls(e, seed)) return;
  const now = stepOf(e, i);
  if (!now || now.state === "confirmed" || !holds(now, was)) return;
  const steps = e.steps.filter((s) => s.i !== i);
  if (steps.some((s) => e.kinds[s.i] !== "permit")) writeEntry({ ...e, steps });
  else removeEntry(seed.id);
}

/** The payment no longer blocks a separate one. It is still never offered again itself. */
export function setAside(id: string): void {
  const e = readEntry(id);
  if (!e || e.settled) return;
  writeEntry({ ...e, at: e.at || Date.now(), aside: true });
}

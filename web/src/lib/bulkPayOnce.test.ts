import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BatchPayment } from "./bulk";
import { mount } from "./testHooks";

// The bulk page with the real journal: one batch is put to the wallet once, whatever another tab or a late answer does.

const BUYER = "0x1111111111111111111111111111111111111111";
const SAFE = "0x2222222222222222222222222222222222222222";
const KEY = "kestrel.pay.bat_A";
const s = vi.hoisted(() => ({
  prompts: 0,
  landed: false,
  offline: false,
  /** Holds the answers about a batch back until it resolves. */
  hold: {} as Record<string, Promise<void> | undefined>,
}));
vi.mock("react", async (real) => (await import("./testHooks")).hooks(await real()));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: BUYER, chainId: 4663, isConnected: true }),
}));
vi.mock("wagmi/actions", () => ({
  getAccount: () => ({ address: BUYER, connector: { id: "w" } }),
  getCapabilities: async () => ({ atomic: { status: "supported" } }),
  sendCalls: async () => ({ id: `b${++s.prompts}` }),
  waitForCallsStatus: async () => ({
    status: "success",
    receipts: [{ status: "success", transactionHash: `0x${"a".repeat(64)}` }],
  }),
}));
vi.mock("./wagmi", () => ({ wagmiConfig: {}, explorerFor: () => "" }));
vi.mock("../config", async (real) => {
  const c = await real<typeof import("../config")>();
  return { ...c, config: { ...c.config, feeSafe: SAFE } };
});
vi.mock("./decode", async (real) => ({
  ...(await real<object>()),
  decodeBulkBatch: () => ({ lines: [], totalOut: 5n }),
}));

const store = new Map<string, string>();
const listeners = new Set<(e: unknown) => void>();
const bulk = await import("./bulk");
const { dropStep, readEntry, removeEntry, settleEntry } = await import("./payJournal");
const { Bulk } = await import("../kestrel/live/Bulk");

const payment = () =>
  ({
    batchId: "bat_A",
    rows: [],
    calls: [],
    total: "5",
    fee: "0",
    lockedUntil: Date.now() + 14 * 60_000,
  }) as unknown as BatchPayment;
const view = (batchId: string, status: string) => ({ batchId, status, rows: 1, ok: 1, failed: 0 });
Object.assign(bulk.bulkApi, {
  list: async () => ({
    batches: [view("bat_A", "awaiting_payment"), view("bat_B", "awaiting_payment")],
  }),
  submitted: async () => ({}),
  get: async (_: unknown, id: string) => {
    if (s.offline) throw new Error("offline");
    const landed = id === "bat_A" && s.landed;
    await s.hold[id];
    return {
      batch: view(id, landed ? "paid" : "awaiting_payment"),
      rows: [{ row: 1, orderStatus: landed ? "landed" : id === "bat_A" ? "built" : null }],
      payment: id === "bat_A" ? payment() : null,
    };
  },
});

beforeEach(() => {
  vi.useFakeTimers();
  store.clear();
  listeners.clear();
  Object.assign(s, { prompts: 0, landed: false, offline: false, hold: {} });
  vi.stubGlobal("window", {
    location: { href: "http://x/", search: "", pathname: "/" },
    history: { replaceState: () => undefined },
    addEventListener: (_: string, f: (e: unknown) => void) => listeners.add(f),
    removeEventListener: (_: string, f: (e: unknown) => void) => listeners.delete(f),
    localStorage: {
      get length() {
        return store.size;
      },
      key: (n: number) => [...store.keys()][n] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  });
  // the journal also keeps its entries in memory
  removeEntry("bat_A");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function page() {
  const p = mount(Bulk, { org: { orgId: "o", token: "t" }, canBuy: true }, () =>
    vi.advanceTimersByTimeAsync(0),
  );
  await p.settle();
  const wait = async (ms = 1) => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let n = 0; n < 5; n++) await p.settle();
  };
  const open = (n: number) =>
    p.act(p.all().filter((e) => e.type === "button" && e.props.children === "Open")[n], "onClick");
  await open(0);
  await wait();
  return { ...p, wait, open };
}
/** The other tab's payment: the same storage, no part in this page. */
const otherTab = () =>
  bulk.sendBulk({
    account: BUYER,
    chainId: 4663,
    payment: payment(),
    allowed: { buyer: BUYER, usdg: SAFE, depositories: [], feeSafe: SAFE },
    atomic: true,
    onStep: () => undefined,
  });
const heard = () => {
  for (const f of listeners) f({ key: KEY, newValue: store.get(KEY) ?? null });
};

test("two tabs: the other tab paid and saw it land first", async () => {
  const p = await page();
  expect(p.button("Sign and pay")).toBeDefined();
  await otherTab();
  await p.wait();
  s.landed = true;
  settleEntry("bat_A");
  heard();
  await p.wait();
  expect(p.button("Sign and pay")).toBeUndefined();
  await expect(otherTab()).rejects.toThrow("already has a payment");
  await p.wait(5_001);
  expect(p.text()).toContain("Paid, cards being bought");
  expect(p.button("Sign and pay")).toBeUndefined();
  expect(s.prompts).toBe(1);
});

test("a wallet that calls a seen payment failed does not bring it back", async () => {
  await otherTab();
  settleEntry("bat_A");
  dropStep(readEntry("bat_A")!, 0, "b1");
  expect(readEntry("bat_A")).toMatchObject({ settled: true, steps: [{ i: 0 }] });
});

test("a batch paid elsewhere, with no record here: it is read again before the wallet is asked", async () => {
  const p = await page();
  s.landed = true;
  await p.act(p.button("Sign and pay"), "onClick");
  await p.wait();
  expect(s.prompts).toBe(0);
  expect(p.button("Sign and pay")).toBeUndefined();
});

test("a server that takes the request and never answers: the wallet is not asked, and the page goes on", async () => {
  const p = await page();
  s.hold = { bat_A: new Promise(() => undefined) };
  await p.act(p.button("Sign and pay"), "onClick");
  expect(p.text()).toContain("Checking the batch");
  await p.wait(10_001);
  expect(p.all().some((e) => String(e.props.error).includes("cannot be reached"))).toBe(true);
  expect(p.button("Sign and pay")?.props.disabled).toBe(false);
  expect(s.prompts).toBe(0);
});

test("a batch that cannot be read again is not put to the wallet", async () => {
  const p = await page();
  s.offline = true;
  await p.act(p.button("Sign and pay"), "onClick");
  await p.wait();
  expect(s.prompts).toBe(0);
});

test("a late answer about the paid batch does not put its payment on another batch", async () => {
  const p = await page();
  await p.act(p.button("Sign and pay"), "onClick");
  s.landed = true;
  await p.wait(5_001);
  expect(s.prompts).toBe(1);
  let goA = () => {};
  let goB = () => {};
  s.hold = { bat_A: new Promise((r) => (goA = r)), bat_B: new Promise((r) => (goB = r)) };
  await p.wait(5_001);
  await p.open(1);
  goA();
  await p.wait();
  goB();
  await p.wait();
  expect(p.text()).toContain("bat_B");
  expect(p.button("Build the payment")).toBeDefined();
  expect(p.button("Sign and pay")).toBeUndefined();
  expect(s.prompts).toBe(1);
});

test("an older answer about the batch before comes in after the new one: the page stays", async () => {
  const p = await page();
  await p.act(p.button("Sign and pay"), "onClick");
  s.landed = true;
  await p.wait(5_001);
  let goA = () => {};
  s.hold = { bat_A: new Promise((r) => (goA = r)) };
  // the page asks for A again, then the buyer opens B, which answers at once
  await p.wait(5_001);
  await p.open(1);
  await p.wait();
  expect(p.text()).toContain("bat_B");
  expect(p.button("Build the payment")).toBeDefined();
  goA();
  await p.wait();
  expect(p.all().some((e) => e.type === "dd" && e.props.children === "bat_B")).toBe(true);
  expect(p.text()).not.toContain("Paid, cards being bought");
  expect(p.button("Build the payment")).toBeDefined();
  expect(p.button("Sign and pay")).toBeUndefined();
  expect(s.prompts).toBe(1);
});

test("another batch that cannot be opened leaves the page on the one it shows", async () => {
  const p = await page();
  s.offline = true;
  await p.open(1);
  await p.wait();
  s.offline = false;
  await p.open(0);
  await p.wait();
  await p.act(p.button("Sign and pay"), "onClick");
  await p.wait();
  s.landed = true;
  await p.wait(5_001);
  expect(p.text()).toContain("Paid, cards being bought");
  expect(s.prompts).toBe(1);
});

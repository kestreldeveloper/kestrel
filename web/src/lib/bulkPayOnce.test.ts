import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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
  /** This workspace does not have the batch. */
  gone: false,
  /** The batch closed with no payment matched to it. */
  closed: false,
  /** The Provider issued the card, and nothing has loaded it. */
  issued: false,
  /** A row that failed the check, with a product id that does not exist. */
  mistyped: false,
  catalog: {} as object,
  /** The cards of the built payment. */
  cards: [] as object[],
  connected: true,
  gets: 0,
  /** Runs while the paying page waits for the batch to be on chain. */
  wait: (async () => undefined) as () => Promise<void>,
  /** What the wallet says when a page asks what became of the payment. */
  wallet: "pending" as "pending" | "mined" | "silent",
  /** Holds the answers about a batch back until it resolves. */
  hold: {} as Record<string, Promise<void> | undefined>,
}));
const mined = {
  status: "success",
  receipts: [{ status: "success", transactionHash: `0x${"a".repeat(64)}` }],
};
vi.mock("react", async (real) => (await import("./testHooks")).hooks(await real()));
vi.mock("wagmi", () => ({
  useAccount: () =>
    s.connected ? { address: BUYER, chainId: 4663, isConnected: true } : { isConnected: false },
}));
vi.mock("wagmi/actions", () => ({
  getAccount: () => ({ address: BUYER, connector: { id: "w" } }),
  getCapabilities: async () => ({ atomic: { status: "supported" } }),
  sendCalls: async () => ({ id: `b${++s.prompts}` }),
  waitForCallsStatus: async () => {
    await s.wait();
    return mined;
  },
  getCallsStatus: async () => {
    if (s.wallet === "silent") return new Promise(() => undefined);
    return s.wallet === "mined" ? mined : { status: "pending" };
  },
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

vi.mock("../kestrel/live/ProductList", () => ({
  useCatalog: () => s.catalog,
}));

const store = new Map<string, string>();
const listeners = new Set<(e: unknown) => void>();
const bulk = await import("./bulk");
const { ApiError } = await import("./api");
const { dropStep, readEntry, removeEntry, settleEntry } = await import("./payJournal");
const { Bulk } = await import("../kestrel/live/Bulk");
const { CardRules } = await import("../kestrel/live/BuyParts");
const { Loading } = await import("../kestrel/live/ui");
const { WalletButton } = await import("../kestrel/live/WalletButton");
const { DAILY_LIMITS, LOAD_WHERE, TWO_PAYMENTS } = await import("./batchFacts");

const payment = () =>
  ({
    batchId: "bat_A",
    payer: BUYER,
    rows: s.cards,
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
  upload: async () => ({ batch: view("bat_A", "building"), report: [] }),
  get: async (_: unknown, id: string) => {
    s.gets += 1;
    if (s.offline) throw new Error("offline");
    if (s.gone) throw new ApiError("No such batch.", 404);
    const landed = id === "bat_A" && s.landed;
    await s.hold[id];
    if (s.closed)
      return {
        batch: view(id, "failed"),
        rows: [{ row: 1, orderStatus: "expired" }],
        payment: null,
      };
    if (s.issued)
      return {
        batch: view(id, "delivering"),
        rows: [
          { row: 1, status: "delivering", orderStatus: "issued", orderId: "ord_1" },
          { row: 2, status: "delivered", orderStatus: "fulfilled", orderId: "ord_2" },
          { row: 3, status: "failed", orderStatus: "refunded", orderId: "ord_3" },
        ],
        payment: null,
      };
    return {
      batch: view(id, landed ? "paid" : "awaiting_payment"),
      rows: [
        {
          row: 1,
          productId: "visa_online",
          orderStatus: landed ? "landed" : id === "bat_A" ? "built" : null,
        },
        ...(s.mistyped ? [{ row: 2, productId: "viza", status: "invalid" }] : []),
      ],
      payment: id === "bat_A" ? payment() : null,
    };
  },
});

beforeEach(() => {
  vi.useFakeTimers();
  store.clear();
  listeners.clear();
  Object.assign(s, {
    prompts: 0,
    landed: false,
    offline: false,
    gone: false,
    closed: false,
    issued: false,
    mistyped: false,
    cards: [],
    connected: true,
    gets: 0,
    catalog: {
      state: "ready",
      data: { products: [{ id: "visa_online", rules: "Online use only." }] },
    },
    wait: async () => undefined,
    wallet: "pending",
    hold: {},
  });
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

async function page(first: number | null = 0) {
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
  if (first !== null) await open(first);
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

test("before the pay button: the limits, the second payment and the rules of each card type", async () => {
  const p = await page();
  const text = p.text();
  const pay = text.indexOf("Sign and pay");
  expect(pay).toBeGreaterThan(-1);
  for (const t of [DAILY_LIMITS, TWO_PAYMENTS, LOAD_WHERE]) {
    expect(text).toContain(t);
    expect(text.indexOf(t)).toBeLessThan(pay);
  }
  const rules = p.all().filter((e) => e.type === CardRules);
  expect(rules.map((e) => e.props.product)).toEqual([
    { id: "visa_online", rules: "Online use only." },
  ]);
  expect(p.all().indexOf(rules[0])).toBeLessThan(p.all().indexOf(p.button("Sign and pay")!));
});

test("a paid batch whose card has no balance yet says so, in its row and above it", async () => {
  s.issued = true;
  const p = await page();
  const table = p.all().find((e) => Array.isArray(e.props.rows));
  const html = renderToStaticMarkup(createElement(table?.type as never, table?.props));
  expect(html).toContain("Issued, not loaded");
  expect(html).not.toContain("On its way");
  // each issued card leads to its order page, where it is loaded; a refunded one has nothing to load
  expect(html).toMatch(/<a href="\/order\/ord_1" class="k-button">Load this card<\/a>/);
  expect(html).toMatch(/<a href="\/order\/ord_2" class="k-button subtle">See the order<\/a>/);
  expect(html).not.toContain("ord_3");
  expect(p.text()).toContain(TWO_PAYMENTS);
  const facts = p.all().filter((e) => e.type === "dd");
  expect(facts[1]?.props.children).toBe("Cards issued, not all loaded");
  expect(Object.values(bulk.STATUS_TEXT).join()).not.toContain("on their way");
});

const rulesOf = (p: Awaited<ReturnType<typeof page>>) =>
  p
    .all()
    .filter((e) => e.type === CardRules)
    .map((e) => e.props.product);

test("the rows of a checked file could not be read: the buyer is told to ask before paying", async () => {
  const p = await page(null);
  s.offline = true;
  await p.act(
    p.all().find((e) => e.type === "form"),
    "onSubmit",
    { preventDefault: () => undefined },
  );
  await p.wait();
  expect(p.button("Request approval")).toBeDefined();
  expect(rulesOf(p)).toEqual([undefined]);
});

test("a row that failed the check adds no card type to the rules", async () => {
  s.mistyped = true;
  expect(rulesOf(await page())).toMatchObject([{ id: "visa_online" }]);
});

test("the catalogue is loading: no false warning, and no payment before the rules", async () => {
  s.catalog = { state: "loading" };
  const p = await page();
  expect(rulesOf(p)).toEqual([]);
  expect(p.all().some((e) => e.type === Loading)).toBe(true);
  expect(p.button("Sign and pay")?.props.disabled).toBe(true);
});

test("the catalogue failed: the warning stays, and it can be asked again", async () => {
  const reload = vi.fn();
  const error = new Error("no catalogue");
  s.catalog = { state: "error", error, reload };
  const p = await page();
  expect(rulesOf(p)).toEqual([undefined]);
  expect(p.all().find((e) => e.props.error === error)?.props.retry).toBe(reload);
  expect(p.button("Sign and pay")?.props.disabled).toBe(true);
});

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
  // A's status is on its own row of the list, not on the batch that is open
  const facts = p.all().filter((e) => e.type === "dd");
  expect(facts[1]?.props.children).toBe("Waiting for the payment");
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

test("on chain and the page was refreshed before the server had it: said until it has, then settled", async () => {
  await otherTab();
  const p = await page(null);
  expect(p.text()).toContain("is on chain and is being matched. Do not pay for the same cards");
  s.offline = true;
  await p.wait(20_001);
  expect(p.text()).toContain("is being matched");
  s.offline = false;
  s.landed = true;
  await p.wait(20_001);
  expect(readEntry("bat_A")).toMatchObject({ settled: true });
  expect(p.text()).not.toContain("is being matched");
  // nobody asked for the batch to be opened
  expect(p.text()).toContain("Check a file to start a batch");
  expect(s.prompts).toBe(1);
});

test("on chain for a batch this workspace does not have: it can be put away", async () => {
  await otherTab();
  s.gone = true;
  const p = await page(null);
  expect(p.text()).toContain("this workspace does not have that batch");
  await p.act(p.button("Hide this"), "onClick");
  await p.wait();
  expect(p.text()).not.toContain("this workspace does not have that batch");
  expect(readEntry("bat_A")).toMatchObject({ settled: true });
});

describe("a batch that was being matched has arrived", () => {
  const row = (p: Awaited<ReturnType<typeof page>>) =>
    p.text().slice(p.text().indexOf("Recent batches"));
  const said = async (p: Awaited<ReturnType<typeof page>>) => {
    expect(p.text()).toContain("The payment of batch bat_A has arrived. Open it");
    expect(p.text()).not.toContain("is being matched");
    expect(row(p)).toContain("bat_A…1Paid, cards being bought");
    await p.act(p.button("Open it"), "onClick");
    await p.wait();
    expect(p.text()).not.toContain("has arrived");
    expect(p.button("Sign and pay")).toBeUndefined();
    expect(s.prompts).toBe(1);
  };

  test("seen by this page: it says so, and the list is right", async () => {
    await otherTab();
    const p = await page(null);
    expect(row(p)).toContain("bat_A…1Waiting for the payment");
    s.landed = true;
    await p.wait(20_001);
    await said(p);
  });

  /** Paid, and refreshed before it was mined. */
  const refreshed = async () => {
    s.wait = () => new Promise(() => undefined);
    void otherTab();
    await vi.advanceTimersByTimeAsync(0);
    expect(readEntry("bat_A")).toMatchObject({ steps: [{ state: "sent" }] });
    const p = await page(null);
    expect(p.text()).toContain("is not finished. Do not pay for the same cards");
    return p;
  };

  test("refreshed before it was mined: followed from there, with nobody opening it", async () => {
    const p = await refreshed();
    await p.wait(20_001);
    expect(p.text()).toContain("is not finished");
    s.wallet = "mined";
    await p.wait(20_001);
    expect(p.text()).toContain("is on chain and is being matched");
    expect(p.text()).not.toContain("is not finished");
    s.landed = true;
    await p.wait(20_001);
    await said(p);
  });

  test("the wallet never answers after the refresh: the word of the server is enough", async () => {
    s.wallet = "silent";
    const p = await refreshed();
    s.landed = true;
    await p.wait(20_001);
    await said(p);
  });

  test("refreshed before it was mined, in a workspace without the batch: said so once it is on chain", async () => {
    s.gone = true;
    const p = await refreshed();
    s.wallet = "mined";
    await p.wait(20_001);
    expect(p.text()).toContain("is on chain, but this workspace does not have that batch");
    expect(p.button("Hide this")).toBeDefined();
  });

  test("seen by another tab first: the same", async () => {
    await otherTab();
    const p = await page(null);
    s.landed = true;
    settleEntry("bat_A");
    heard();
    await p.wait();
    await said(p);
  });
});

test("on chain for a batch that closed: said so, not that it is unpaid, and it can be put away", async () => {
  await otherTab();
  s.closed = true;
  const p = await page(null);
  expect(p.text()).toContain("is on chain, but the batch has closed. Contact support");
  expect(p.text()).not.toContain("is being matched");
  await p.open(0);
  await p.wait();
  const box = () => p.all().find((e) => e.props.title === "The payment of this batch");
  expect(box()?.props.text).toContain("is on chain, but the batch has closed");
  expect(box()?.props.text).not.toContain("no complete payment was seen");
  await p.open(1);
  await p.wait();
  await p.act(p.button("Hide this"), "onClick");
  await p.wait();
  expect(p.text()).not.toContain("The payment of batch");
  expect(readEntry("bat_A")).toMatchObject({ settled: true, end: "closed" });
});

const { LockCountdown } = await import("../kestrel/live/Countdown");
/** A component of the page as markup, by the words it shows. */
const drawn = (p: Awaited<ReturnType<typeof page>>, words: string) =>
  p
    .all()
    .filter((e) => typeof e.type === "function" && (e.props.payment || e.props.decoded))
    .map((e) => renderToStaticMarkup(createElement(e.type as never, e.props)))
    .find((html) => html.includes(words))
    ?.replace(/<[^>]+>/g, "");
const fees = { feeBps: 0, feeFlatMicros: "10100000", rules: "Online use only." };
const card = (productId: string, amountMicros: string) => ({
  productId,
  amountMicros,
  amountIn: "10000000",
  providerFeeMicros: "10000000",
  kestrelFeeMicros: "750000",
});

test("before the pay button: about what the second payments take, and both together", async () => {
  s.cards = [card("visa_online", "50000000"), card("visa_online", "50000000")];
  s.catalog = {
    state: "ready",
    data: { kestrelFeeBps: 150, products: [{ id: "visa_online", ...fees }] },
  };
  const p = await page();
  const text = drawn(p, "Estimate: loading all 2 cards");
  // twice $50 and the $0.10 load fee: the issue fee and the Kestrel fee are in the first payment (0.000005 here)
  expect(text).toMatch(/takes about 100\.20? USDG in second payments, plus the bridge fee of each/);
  expect(text).toMatch(/Both payments together: about 100\.2\d* USDG/);
});

test("a card type that left the catalogue: the second payments cannot be estimated", async () => {
  s.cards = [card("gone_card", "50000000")];
  s.catalog = {
    state: "ready",
    data: { kestrelFeeBps: 150, products: [{ id: "visa_online", ...fees }] },
  };
  const p = await page();
  expect(drawn(p, "cannot be estimated")).toContain("gone_card");
  expect(drawn(p, "Estimate: loading")).toBeUndefined();
});

test("how long the payment can be signed is on the page, and it is not signed after that", async () => {
  const p = await page();
  const until = p.all().find((e) => e.type === LockCountdown)?.props.until as number;
  expect(until).toBeGreaterThan(Date.now());
  expect(p.button("Sign and pay")?.props.disabled).toBe(false);
  s.offline = true;
  await p.wait(15 * 60_000);
  expect(p.button("Sign and pay")?.props.disabled).toBe(true);
});

test("once the lock has ended, the page says what to do instead of what will be signed", async () => {
  s.cards = [card("visa_online", "50000000")];
  s.catalog = {
    state: "ready",
    data: { kestrelFeeBps: 150, products: [{ id: "visa_online", ...fees }] },
  };
  const p = await page();
  expect(drawn(p, "will be asked to sign")).toBeDefined();
  expect(drawn(p, "Estimate: loading")).toBeDefined();
  await p.wait(15 * 60_000);
  expect(drawn(p, "will be asked to sign")).toBeUndefined();
  expect(drawn(p, "The payment of this batch")).toBeDefined();
  expect(drawn(p, "Estimate: loading")).toBeUndefined();
  const lock = p.all().find((e) => e.type === LockCountdown);
  const text = renderToStaticMarkup(createElement(LockCountdown, lock?.props as never));
  expect(text).toContain("can no longer be signed. To order these cards, change a memo");
  // the batch closes on the server later: the page sees it by itself, and still says what to do
  s.closed = true;
  await p.wait(5_001);
  expect(p.text()).toContain("This batch closed and no payment was seen for it. If money left");
  expect(p.text()).toContain("change a memo in the file and check it again");
  expect(p.button("Sign and pay")).toBeUndefined();
});

test("a built payment opened without a wallet: the page asks for the one it was built for", async () => {
  s.connected = false;
  const p = await page();
  expect(p.text()).toContain(`connect the wallet it was built for: ${BUYER}`);
  expect(p.all().filter((e) => e.type === WalletButton)).toHaveLength(1);
  expect(p.all().some((e) => e.type === LockCountdown)).toBe(true);
  expect(p.button("Sign and pay")).toBeUndefined();
  s.offline = true;
  await p.wait(15 * 60_000);
  // nothing to connect for any more
  expect(p.all().some((e) => e.type === WalletButton)).toBe(false);
  expect(p.all().some((e) => e.type === LockCountdown)).toBe(true);
});

test("once it is paid, the table no longer says that the wallet will be asked", async () => {
  const p = await page();
  expect(drawn(p, "will be asked to sign")).toBeDefined();
  await p.act(p.button("Sign and pay"), "onClick");
  s.landed = true;
  await p.wait(5_001);
  expect(drawn(p, "will be asked to sign")).toBeUndefined();
  expect(drawn(p, "The payment of this batch")).toBeDefined();
});

test("the rows are read again once the payment is built, and the payment stays without them", async () => {
  Object.assign(bulk.bulkApi, { pay: async () => ({ ...payment(), batchId: "bat_B" }) });
  const p = await page(1);
  const before = s.gets;
  s.offline = true;
  await p.act(p.button("Build the payment"), "onClick");
  await p.wait();
  expect(s.gets).toBeGreaterThan(before);
  expect(p.all().some((e) => String(e.props.error).includes("offline"))).toBe(false);
  expect(p.button("Sign and pay")).toBeDefined();
});

test("a server that does not answer after the build does not hold up the pay button", async () => {
  Object.assign(bulk.bulkApi, { pay: async () => ({ ...payment(), batchId: "bat_B" }) });
  const p = await page(1);
  s.hold = { bat_B: new Promise(() => undefined) };
  await p.act(p.button("Build the payment"), "onClick");
  await p.wait();
  expect(p.button("Sign and pay")?.props.disabled).toBe(false);
});

test("the product ids to write are listed with their names", async () => {
  const limits = { minUsdMicros: "1000000", maxUsdMicros: "900000000" };
  s.catalog = { state: "ready", data: { products: [{ id: "visa_online", ...limits }] } };
  const p = await page(null);
  expect(p.text()).toMatch(/visa_online for Visa/);
  const example = p.all().find((e) => e.type === "textarea")?.props.placeholder as string;
  expect(example).toContain("\r\nvisa_online,50.00,");
});

test("closed to new orders: the bulk page says so in plain words", async () => {
  Object.assign(bulk.bulkApi, {
    pay: async () => {
      throw new ApiError("Closed to new orders.", 503, "CLOSED");
    },
  });
  const p = await page(1);
  await p.act(p.button("Build the payment"), "onClick");
  await p.wait();
  const errors = p.all().map((e) => String(e.props.error));
  expect(errors.join()).toContain("Kestrel is not taking orders right now. Nothing was charged.");
});

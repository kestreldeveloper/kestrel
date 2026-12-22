import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Checkout as Quote } from "./api";

// One browser, two tabs, one order: whatever the tabs know of each other, the wallet is asked to pay an id once.
// A tab is every module loaded afresh; the storage, the wallet and the server are shared.

const BUYER = "0x1111111111111111111111111111111111111111";
const SAFE = "0x2222222222222222222222222222222222222222";
const CARD = "ord_card";
const DAY = 86_400_000;
type Order = { id: string; status: string; lockedUntil: number };
const s = vi.hoisted(() => ({
  /** The id each prompt was for. */
  prompts: [] as string[],
  orders: [] as Order[],
  offline: false,
  /** The server takes the request and never answers. */
  hangs: false,
  /** Keeps the server's word on an order at "built", as before the worker has matched the payment. */
  behind: false,
  /** Answers one prompt; the default sends it. */
  wallet: (async () => undefined) as () => Promise<void>,
  /** Runs while the page waits for the batch to be on chain. */
  wait: (async () => undefined) as () => Promise<void>,
  atomic: true,
  went: [] as string[],
}));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: BUYER, chainId: 4663, isConnected: true }),
  useBalance: () => ({}),
  useReadContract: () => ({}),
  useSwitchChain: () => ({ switchChain: () => undefined }),
}));
const hash = `0x${"a".repeat(64)}`;
const receipt = { status: "success", transactionHash: hash };
const asked = async (id: string) => {
  s.prompts.push(id);
  await s.wallet();
};
vi.mock("wagmi/actions", () => ({
  getAccount: () => ({ address: BUYER, chainId: 4663, connector: { id: "w" } }),
  getCapabilities: async () => ({ atomic: { status: s.atomic ? "supported" : "no" } }),
  sendCalls: async (_: unknown, c: { calls: { data: string }[] }) => {
    await asked(idOf(c.calls[0]?.data));
    return { id: "b1" };
  },
  sendTransaction: async (_: unknown, c: { data: string }) => {
    await asked(idOf(c.data));
    return hash;
  },
  waitForCallsStatus: async () => {
    await s.wait();
    return { status: "success", receipts: [receipt] };
  },
  waitForTransactionReceipt: async () => receipt,
}));
vi.mock("./wagmi", () => ({ wagmiConfig: {}, explorerFor: () => "" }));
vi.mock("../config", async (real) => {
  const c = await real<typeof import("../config")>();
  return { ...c, config: { ...c.config, feeSafe: SAFE } };
});
vi.mock("./decode", async (real) => ({
  ...(await real<object>()),
  decodeCheckoutBatch: () => ({ lines: [{ kind: "deposit", amount: 5n }], totalOut: 5n }),
}));
vi.mock("../kestrel/live/nav", () => ({
  Link: "a",
  useNavigate: () => (to: string) => s.went.push(to),
  useParams: () => ({ id: s.orders[0]?.id }),
  useSearchParams: () => [new URLSearchParams()],
}));
const product = { id: "p", minUsdMicros: "1", maxUsdMicros: "900000000", feeBps: 0 };
const catalog = {
  state: "ready",
  data: { products: [{ ...product, feeFlatMicros: "0" }], payWith: ["USDG"] },
};
vi.mock("../kestrel/live/ProductList", () => ({ useCatalog: () => catalog }));
vi.mock("./account", () => ({ chosenOrg: () => null, sessionToken: () => null, orgApi: {} }));

const idOf = (data = "") => s.orders[Number(data)]?.id ?? "?";
const view = (o: Order) =>
  ({
    orderId: o.id,
    status: s.behind ? "built" : o.status,
    lockedUntil: new Date(o.lockedUntil).toISOString(),
    leg: "topup",
    parentOrderId: CARD,
    depositId: "0x1",
    fees: {
      cardMicros: "50000000",
      providerFeeMicros: "0",
      relayFeeMicros: "0",
      kestrelFeeMicros: "0",
      totalMicros: "50000000",
      maxTotalMicros: "50000000",
    },
    calls: [{ to: SAFE, data: `0x0${s.orders.indexOf(o)}`, value: "0" }],
  }) as unknown as Quote;
/** As createCardTopup: the open payment is offered again while it can be signed, a new one once it is settled. */
const offer = async () => {
  let o = s.orders.find((x) => x.status === "built");
  if (!o) {
    o = { id: `ord_${s.orders.length + 1}`, status: "built", lockedUntil: Date.now() + 900_000 };
    s.orders.push(o);
  }
  return view(o);
};
vi.mock("./api", async (real) => ({
  ...(await real<object>()),
  api: {
    quote: () => offer(),
    cardTopup: () => offer(),
    submitted: async () => ({}),
    checkout: async (id: string) => {
      if (s.hangs) return new Promise<Quote>(() => undefined);
      if (s.offline) throw new Error("The Kestrel API cannot be reached.");
      return view(s.orders.find((o) => o.id === id) as Order);
    },
  },
}));

const store = new Map<string, string>();
let listeners = new Set<(e: unknown) => void>();
/** The browser tells the tabs what changed in the storage. */
const heard = () => {
  for (const o of s.orders) {
    const key = `kestrel.pay.${o.id}`;
    for (const f of listeners) f({ key, newValue: store.get(key) ?? null });
  }
};
beforeEach(() => {
  vi.useFakeTimers();
  store.clear();
  listeners = new Set();
  Object.assign(s, {
    prompts: [],
    orders: [],
    offline: false,
    hangs: false,
    behind: false,
    atomic: true,
  });
  s.went = [];
  s.wallet = async () => undefined;
  s.wait = async () => undefined;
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
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pause = () => vi.advanceTimersByTimeAsync(0);
async function tab() {
  vi.resetModules();
  // each tab has its own hooks: a mock is otherwise kept when the modules are loaded afresh
  vi.doMock("react", async (real) => (await import("./testHooks")).hooks(await real<object>()));
  const { mount } = await import("./testHooks");
  const journal = await import("./payJournal");
  const { CardTopupPanel } = await import("../kestrel/live/CardTopupPanel");
  const { Checkout } = await import("../kestrel/live/Checkout");
  const { Order } = await import("../kestrel/live/Order");
  const { decodeAndSend } = await import("./pay");
  /** The card page, with a load built and ready to sign. */
  const load = async () => {
    const card = {
      orderId: CARD,
      status: "fulfilled",
      fees: { cardMicros: "50000000", kestrelFeeMicros: "0" },
      progress: { status: "fulfilled", topup: { available: true, credited: 1 } },
    } as unknown as Quote;
    const p = mount(CardTopupPanel, { card }, pause);
    await p.settle();
    await p.act(p.button("Load the card"), "onClick");
    return p;
  };
  const checkout = async () => {
    const p = mount(Checkout, undefined as never, pause);
    await p.settle();
    const field = (k: string, v: string) => p.all().find((e) => e.props[k] === v);
    await p.act(field("type", "email"), "onChange", { target: { value: "a@example.com" } });
    await p.act(field("autoComplete", "name"), "onChange", { target: { value: "Ann Bee" } });
    const form = p.all().find((e) => e.type === "form");
    await p.act(form, "onSubmit", { preventDefault: () => undefined });
    return p;
  };
  /** /order/<the first order>. */
  const orderPage = async () => {
    const p = mount(Order, undefined as never, pause);
    await p.settle();
    return p;
  };
  const send = (id: string, kind: "order" | "load" | "topup") =>
    decodeAndSend({
      pay: { id, kind },
      account: BUYER,
      chainId: 4663,
      calls: [{ to: SAFE, data: "0x00", value: "0" }],
      allowed: { buyer: BUYER, usdg: SAFE, depositories: [], feeSafe: SAFE },
      shownTotal: 5n,
      unit: "USDG",
      stillValid: () => true,
      onStep: () => undefined,
    });
  return { journal, load, checkout, orderPage, send };
}

type Tab = Awaited<ReturnType<typeof tab>>;
type Page = Awaited<ReturnType<Tab["load"]>>;
const SIGN = { load: "Load the card and sign", checkout: "Pay and sign" } as const;
const NEXT = { load: "Start a new load payment", checkout: "Change details" } as const;

describe.each(["load", "checkout"] as const)("two tabs hold the same %s", (screen) => {
  /** Two tabs that both built the order and can both sign it. */
  async function two(): Promise<[Tab, Page]> {
    const one = await tab();
    const first = await one[screen]();
    const other = await (await tab())[screen]();
    expect(s.orders).toHaveLength(1);
    expect(other.button(SIGN[screen])?.props.disabled).toBe(false);
    await pay(first);
    expect(s.prompts).toEqual(["ord_1"]);
    return [one, other];
  }
  const pay = (p: Page) => p.act(p.button(SIGN[screen]), "onClick");

  test("the other tab paid and saw it land: it is not offered here", async () => {
    const [one, other] = await two();
    s.orders[0]!.status = "landed";
    await one.orderPage();
    heard();
    await other.settle();
    expect(other.button(SIGN[screen])).toBeUndefined();
    expect(other.text()).toContain("already has a payment or has closed");
    expect(s.prompts).toEqual(["ord_1"]);
  });

  test("this tab heard nothing of it and its server answer is old: the wallet is not asked", async () => {
    const [one, other] = await two();
    s.orders[0]!.status = "landed";
    await one.orderPage();
    s.behind = true;
    await pay(other);
    expect(s.prompts).toEqual(["ord_1"]);
  });

  test("the box of an unfinished payment sees it land in this tab", async () => {
    const [, other] = await two();
    heard();
    await other.settle();
    expect(other.button(SIGN[screen])).toBeUndefined();
    s.orders[0]!.status = "landed";
    const { UnfinishedOrder } = await import("../kestrel/live/Unfinished");
    const { mount } = await import("./testHooks");
    const { readEntry } = await import("./payJournal");
    const box = mount(UnfinishedOrder, { entry: readEntry("ord_1") as never }, pause);
    await box.settle();
    expect(readEntry("ord_1")).toMatchObject({ settled: true });
    // the server is behind and offers the same order once more
    s.orders[0]!.status = "built";
    const third = await (await tab())[screen]();
    expect(third.button(SIGN[screen])).toBeUndefined();
    expect(s.prompts).toEqual(["ord_1"]);
  });

  test("the next one, with another id, is paid as usual", async () => {
    const [one] = await two();
    s.orders[0]!.status = "fulfilled";
    await one.orderPage();
    const next = await (await tab())[screen]();
    expect(next.text()).not.toContain("not finished");
    await pay(next);
    expect(s.prompts).toEqual(["ord_1", "ord_2"]);
    expect(s.went.at(-1)).toContain("/order/ord_2");
  });

  test("the first tab was declined: the other one may still pay", async () => {
    const first = await (await tab())[screen]();
    const other = await (await tab())[screen]();
    s.wallet = async () => {
      throw Object.assign(new Error("no"), { code: 4001 });
    };
    await pay(first);
    s.wallet = async () => undefined;
    await pay(other);
    expect(s.prompts).toEqual(["ord_1", "ord_1"]);
    expect(s.went.at(-1)).toContain("/order/ord_1");
  });

  test.each([true, false])(
    "paid and landed at once: nothing leads away from the order (batch: %s)",
    async (atomic) => {
      s.atomic = atomic;
      const p = await (await tab())[screen]();
      s.wait = async () => void (s.orders[0]!.status = "landed");
      await pay(p);
      s.orders[0]!.status = "landed";
      heard();
      await p.settle();
      // the box is another component, which the hooks of the tests do not run: when the page draws it, run it here
      const { UnfinishedOrder } = await import("../kestrel/live/Unfinished");
      const box = p.all().find((e) => e.type === UnfinishedOrder);
      if (box) {
        const { mount } = await import("./testHooks");
        await mount(UnfinishedOrder, box.props as never, pause).settle();
      }
      expect(box).toBeUndefined();
      expect(s.went).toHaveLength(1);
      expect(s.went[0]).toContain("/order/ord_1?tx=");
    },
  );

  test("paid on another device, with no record here: the order is read again first", async () => {
    const p = await (await tab())[screen]();
    s.orders[0]!.status = "landed";
    await pay(p);
    expect(s.prompts).toEqual([]);
    expect(p.text().match(/already has a payment or has closed/g)).toHaveLength(1);
    // the page stops offering it, and the next one can be started
    expect(p.button(SIGN[screen])).toBeUndefined();
    expect(p.button(NEXT[screen])).toBeDefined();
  });

  test("sent from here, not on chain in time, then seen: what is said is true and leads to the order", async () => {
    const p = await (await tab())[screen]();
    s.wait = async () => {
      throw new Error("timed out");
    };
    await pay(p);
    s.orders[0]!.status = "landed";
    await (await tab()).orderPage();
    heard();
    await p.settle();
    expect(p.text()).toContain("already has a payment or has closed");
    expect(p.text()).not.toContain("your wallet was not asked");
    expect(p.text()).not.toContain("Still waiting");
    expect(p.all().some((e) => e.props.to === "/order/ord_1")).toBe(true);
  });

  test("a server that never answers: the page says what it waits for, and gives the button back", async () => {
    const p = await (await tab())[screen]();
    s.hangs = true;
    await pay(p);
    expect(p.text()).toContain("Checking the order");
    expect(p.text()).not.toContain("in your wallet");
    await vi.advanceTimersByTimeAsync(10_001);
    await p.settle();
    expect(p.text()).toContain("cannot be reached");
    expect(p.button(SIGN[screen])?.props.disabled).toBe(false);
    expect(s.prompts).toEqual([]);
  });

  test("an order that cannot be read again is not put to the wallet, and can be tried again", async () => {
    const p = await (await tab())[screen]();
    s.offline = true;
    await pay(p);
    expect(s.prompts).toEqual([]);
    expect(p.text()).toContain("cannot be reached");
    s.offline = false;
    await pay(p);
    expect(s.prompts).toEqual(["ord_1"]);
  });
});

test.each([
  ["order", true],
  ["load", false],
  ["topup", true],
  ["topup", false],
] as const)("a settled %s is refused by the sender (batch: %s)", async (kind, atomic) => {
  s.atomic = atomic;
  await offer();
  const t = await tab();
  await t.send("ord_1", kind);
  t.journal.settleEntry("ord_1");
  await expect((await tab()).send("ord_1", kind)).rejects.toThrow("already has a payment");
  expect(s.prompts).toHaveLength(1);
});

test("the price lock is looked at after the order was read, right before the wallet", async () => {
  await offer();
  const t = await tab();
  const { ask } = await import("./paySend");
  const seed = { id: "ord_1", kind: "load", chainId: 1, account: BUYER, mode: "batch" } as const;
  const steps: string[] = [];
  await ask({ ...seed, digest: "d", kinds: ["batch"] }, 0, {
    step: "Confirm",
    onStep: (x) => void steps.push(x),
    check: () => void steps.push(t.journal.readEntry("ord_1") ? "late" : "check"),
    prompt: async () =>
      void steps.push(t.journal.readEntry("ord_1") ? "prompt" : "not written down"),
  });
  expect(steps).toEqual(["Checking the order", "check", "Confirm", "prompt"]);
});

describe("settled records", () => {
  test("block nothing, and are forgotten after 30 days", async () => {
    await offer();
    const t = await tab();
    const { blocking } = await import("./unfinished");
    s.wallet = async () => {
      throw new Error("connection lost");
    };
    await expect(t.send("ord_1", "order")).rejects.toThrow("did not say");
    expect(blocking(t.journal.listEntries())).toBeDefined();
    t.journal.settleEntry("ord_1");
    expect(blocking(t.journal.listEntries())).toBeUndefined();
    s.wallet = async () => undefined;
    vi.setSystemTime(Date.now() + 29 * DAY);
    await t.send("top_2", "topup");
    expect(store.has("kestrel.pay.ord_1")).toBe(true);
    vi.setSystemTime(Date.now() + 2 * DAY);
    await t.send("top_3", "topup");
    // one that was never settled is not forgotten
    expect([...store.keys()]).toEqual(["kestrel.pay.top_2", "kestrel.pay.top_3"]);
  });

  test("are the last word when a call is claimed, with the same calls or others", async () => {
    await offer();
    const t = await tab();
    await t.send("ord_1", "order");
    t.journal.settleEntry("ord_1");
    const e = t.journal.readEntry("ord_1")!;
    // a call that is not in the entry yet: only the settled mark speaks against it
    expect(t.journal.claimStep({ ...e, kinds: ["batch", "fee"] }, 1)).toBe(false);
    expect(t.journal.claimStep({ ...e, digest: "other" }, 0)).toBe(false);
    const { settled: _, ...seed } = e;
    t.journal.settleEntry("ord_9", { ...seed, id: "ord_9" });
    expect(t.journal.claimStep({ ...e, id: "ord_9", digest: "other" }, 0)).toBe(false);
    expect(t.journal.readEntry("ord_9")).toMatchObject({ steps: [], digest: e.digest });
    expect(t.journal.readEntry("ord_1")).toEqual(e);
  });

  test("so are payments on chain that nobody settled and lone approvals, but not one with no known end", async () => {
    const t = await tab();
    const seed = {
      kind: "order" as const,
      chainId: 1,
      account: BUYER,
      mode: "single" as const,
      digest: "d",
      kinds: ["approve", "deposit"] as ("approve" | "deposit")[],
    };
    t.journal.setStep({ ...seed, id: "ord_chain" }, { i: 1, state: "confirmed" });
    t.journal.setStep({ ...seed, id: "ord_approve" }, { i: 0, state: "confirmed" });
    t.journal.setStep({ ...seed, id: "ord_sent" }, { i: 1, state: "sent" });
    vi.setSystemTime(Date.now() + 29 * DAY);
    t.journal.setStep({ ...seed, id: "ord_new" }, { i: 1, state: "sent" });
    expect(store.size).toBe(4);
    vi.setSystemTime(Date.now() + 2 * DAY);
    t.journal.setStep({ ...seed, id: "ord_newer" }, { i: 1, state: "sent" });
    expect([...store.keys()]).toEqual(
      ["ord_sent", "ord_new", "ord_newer"].map((id) => `kestrel.pay.${id}`),
    );
  });

  test("stay settled when storage is full, emptied by another tab, or set aside", async () => {
    await offer();
    const t = await tab();
    const off = t.journal.subscribe(() => undefined);
    await t.send("ord_1", "order");
    const { setItem } = window.localStorage;
    window.localStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    t.journal.settleEntry("ord_1");
    window.localStorage.setItem = setItem;
    t.journal.setAside("ord_1");
    store.clear();
    heard();
    off();
    expect(t.journal.readEntry("ord_1")).toMatchObject({ settled: true });
    await expect(t.send("ord_1", "order")).rejects.toThrow("already has a payment");
    expect(s.prompts).toHaveLength(1);
  });
});

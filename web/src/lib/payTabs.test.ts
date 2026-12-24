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
  /** What was sent is on chain, for a page that looks it up. */
  mined: false,
  /** The wallet takes the question about a batch and never answers. */
  silent: false,
  /** What the wallet says about a batch, 12 seconds after it was asked. */
  late: null as object | null,
  /** The server does not keep the orders any more. */
  gone: false,
  /** The server keeps the orders and not their quotes. */
  quoteless: false,
  /** The wallet on this page is not the one that paid for the card. */
  notPayer: false,
  /** Instead of the catalogue. */
  catalog: null as object | null,
  /** The hashes the server was told, by order. */
  told: [] as [string, string[]][],
  /** The query of the page's address. */
  query: "",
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
  waitForTransactionReceipt: async () => {
    await s.wait();
    return receipt;
  },
  getCallsStatus: async () =>
    s.late
      ? new Promise((r) => setTimeout(r, 12_000, s.late))
      : s.silent
        ? new Promise(() => undefined)
        : s.mined
          ? { status: "success", receipts: [receipt] }
          : { status: "pending" },
  getTransactionReceipt: async () => {
    if (!s.mined) throw new Error("not found");
    return receipt;
  },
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
  useSearchParams: () => [new URLSearchParams(s.query)],
}));
const product = { id: "p", minUsdMicros: "1", maxUsdMicros: "900000000", feeBps: 0 };
const catalog = {
  state: "ready",
  data: { products: [{ ...product, feeFlatMicros: "0" }], payWith: ["USDG"] },
};
vi.mock("../kestrel/live/ProductList", () => ({ useCatalog: () => s.catalog ?? catalog }));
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
    cardTopup: async () => {
      const { ApiError } = await import("./api");
      if (s.notPayer) throw new ApiError("Order not found.", 404);
      return offer();
    },
    submitted: async (id: string, hashes: string[]) => {
      s.told.push([id, hashes]);
      return {};
    },
    checkout: async (id: string) => {
      if (s.hangs) return new Promise<Quote>(() => undefined);
      if (s.offline) throw new Error("The Kestrel API cannot be reached.");
      const { ApiError } = await import("./api");
      if (s.gone) throw new ApiError("No such order.", 404);
      const o = view(s.orders.find((x) => x.id === id) as Order);
      return s.quoteless ? { ...o, quoteExpired: true, calls: [] } : o;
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
    mined: false,
    silent: false,
    late: null,
    gone: false,
    quoteless: false,
    notPayer: false,
    catalog: null,
    query: "",
  });
  s.told = [];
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
  const { UnfinishedBox, UnfinishedOrder } = await import("../kestrel/live/Unfinished");
  const { describeUnfinished } = await import("./unfinished");
  const { decodeAndSend } = await import("./pay");
  const cardPage = async () => {
    const card = {
      orderId: CARD,
      status: "fulfilled",
      fees: { cardMicros: "50000000", kestrelFeeMicros: "0" },
      progress: { status: "fulfilled", topup: { available: true, credited: 1 } },
    } as unknown as Quote;
    const p = mount(CardTopupPanel, { card }, pause);
    await p.settle();
    return p;
  };
  /** The card page, with a load built and ready to sign. */
  const load = async () => {
    const p = await cardPage();
    await p.act(p.button("Load the card"), "onClick");
    return p;
  };
  const checkoutPage = async () => {
    const p = mount(Checkout, undefined as never, pause);
    await p.settle();
    return p;
  };
  const checkout = async () => {
    const p = await checkoutPage();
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
  /** A page together with the box it draws, for as long as it draws it. */
  const withBox = async (page: Awaited<ReturnType<typeof checkoutPage>>) => {
    type Props = Parameters<typeof UnfinishedOrder>[0];
    let box: { props: Props; run: ReturnType<typeof mount<Props>> } | undefined;
    const draw = async () => {
      for (let n = 0; n < 4; n++) {
        await page.settle();
        const props = page.all().find((e) => e.type === UnfinishedOrder)?.props as
          Props | undefined;
        if (box && box.props.entry.id !== props?.entry.id) {
          box.run.unmount();
          box = undefined;
        }
        if (!props) continue;
        if (box) Object.assign(box.props, props);
        else {
          const mine = { ...props };
          box = { props: mine, run: mount(UnfinishedOrder, mine, pause) };
        }
        await box.run.settle();
      }
    };
    await draw();
    const inner = () =>
      box?.run.all().find((e) => e.type === UnfinishedBox)?.props as
        Parameters<typeof UnfinishedBox>[0] | undefined;
    return {
      page,
      shown: () => !!box,
      text: () =>
        box
          ? (inner()?.text ?? describeUnfinished(box.props.entry, inner()?.seen ?? null).text)
          : "",
      aside: () => inner()?.aside,
      close: () => box?.run.unmount(),
      draw,
      wait: async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms);
        await draw();
      },
    };
  };
  return { journal, load, checkout, cardPage, checkoutPage, orderPage, send, withBox };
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

describe.each([
  ["load", true],
  ["load", false],
  ["checkout", true],
  ["checkout", false],
] as const)("a %s payment is on chain before the server has it (batch: %s)", (screen, atomic) => {
  const PAGE = { load: "cardPage", checkout: "checkoutPage" } as const;
  const NEW = { load: "Load the card", checkout: "Get a quote" } as const;
  const TO = `/order/ord_1?tx=${hash}`;
  const CHECK = 20_000;
  type Shown = Awaited<ReturnType<Tab["withBox"]>>;
  const opened = async () => {
    const t = await tab();
    return { t, w: await t.withBox(await t[PAGE[screen]]()) };
  };
  /** A new payment can be started on this page. */
  const free = (w: Shown) => {
    const b = w.page.button(NEW[screen]);
    return !!b && !b.props.disabled;
  };
  const held = (w: Shown) => {
    expect(w.shown()).toBe(true);
    expect(free(w)).toBe(false);
  };
  const pay = async () => {
    s.atomic = atomic;
    const p = await (await tab())[screen]();
    await p.act(p.button(SIGN[screen]), "onClick");
    expect(s.prompts).toEqual(["ord_1"]);
  };
  /** Paid, and refreshed before it was mined. */
  const refreshed = async () => {
    s.wait = () => new Promise(() => undefined);
    await pay();
    expect(s.went).toEqual([]);
    return opened();
  };
  /** Paid as usual: the buyer was led to the order, and left before the server had the payment. */
  const left = async () => {
    await pay();
    expect(s.went).toHaveLength(1);
    s.went = [];
  };

  test("mined after a refresh: it stays on screen until the server has it, then leads to the order once", async () => {
    const { t, w } = await refreshed();
    held(w);
    expect(w.text()).toContain("Still waiting");
    s.mined = true;
    for (let n = 0; n < 4; n++) {
      await w.wait(CHECK);
      held(w);
      expect(w.text()).toContain("on chain and is being matched");
    }
    expect(s.went).toEqual([]);
    s.orders[0]!.status = "landed";
    await w.wait(CHECK);
    expect(s.went).toEqual([TO]);
    expect(t.journal.readEntry("ord_1")).toMatchObject({ settled: true });
    await w.wait(3 * CHECK);
    expect(s.went).toHaveLength(1);
    expect(s.prompts).toEqual(["ord_1"]);
  });

  test("refreshed once more while it is matched: the same", async () => {
    const { w: first } = await refreshed();
    s.mined = true;
    await first.wait(CHECK);
    first.close();
    const { w } = await opened();
    held(w);
    s.orders[0]!.status = "landed";
    await w.wait(CHECK);
    expect(s.went).toEqual([TO]);
  });

  test("the server already has it when the buyer comes back: settled, nobody is led away, the next one is paid", async () => {
    await left();
    s.orders[0]!.status = "fulfilled";
    const { t, w } = await opened();
    expect(w.shown()).toBe(false);
    expect(free(w)).toBe(true);
    expect(s.went).toEqual([]);
    expect(t.journal.readEntry("ord_1")).toMatchObject({ settled: true });
    // said once, in case the buyer never saw the order page
    expect(w.page.text()).toContain("Your earlier payment has arrived");
    expect(w.page.all().some((e) => e.props.to === TO)).toBe(true);
    const next = await (await tab())[screen]();
    expect(next.text()).not.toContain("Your earlier payment");
    await next.act(next.button(SIGN[screen]), "onClick");
    expect(s.prompts).toEqual(["ord_1", "ord_2"]);
  });

  test.each(["gone", "expired"])(
    "the order is %s: not said to be unpaid, and it can be put away",
    async (how) => {
      await left();
      if (how === "gone") s.gone = true;
      else s.orders[0]!.status = "expired";
      const { t, w } = await opened();
      held(w);
      expect(w.text()).toContain("before you pay again");
      expect(w.text().includes("no longer kept here")).toBe(how === "gone");
      expect(w.aside()?.label).toBe("Hide this");
      w.aside()?.onClick();
      await w.draw();
      expect(w.shown()).toBe(false);
      expect(free(w)).toBe(true);
      expect(s.went).toEqual([]);
      expect(t.journal.readEntry("ord_1")).toMatchObject({ settled: true });
    },
  );

  test("the API cannot be read: nothing new is offered until it can", async () => {
    await left();
    s.offline = true;
    const { w } = await opened();
    for (let n = 0; n < 3; n++) {
      held(w);
      expect(w.aside()).toBeUndefined();
      await w.wait(CHECK);
    }
    s.offline = false;
    await w.wait(CHECK);
    held(w);
    // it was read once and cannot be read now
    s.offline = true;
    await w.wait(CHECK);
    held(w);
    expect(w.aside()).toBeUndefined();
    s.offline = false;
    s.orders[0]!.status = "landed";
    await w.wait(CHECK);
    expect(s.went).toEqual([TO]);
  });

  test("its quote is gone and it is still looked for: the server is told of it, and it is not said to be closed", async () => {
    await left();
    s.quoteless = true;
    s.told = [];
    const { t, w } = await opened();
    held(w);
    expect(s.told).toContainEqual(["ord_1", [hash]]);
    expect(w.text()).toContain("being matched to the order. Do not pay again");
    expect(w.aside()?.label).toBe(screen === "load" ? undefined : "Buy another card as well");
    expect(t.journal.readEntry("ord_1")?.settled).toBeUndefined();
    s.orders[0]!.status = "landed";
    await w.wait(CHECK);
    expect(s.went).toEqual([TO]);
  });

  const ARRIVED = "Your earlier payment has arrived";
  const says = (w: Shown) => {
    expect(w.shown()).toBe(false);
    expect(w.page.text().match(new RegExp(ARRIVED, "g"))).toHaveLength(1);
    expect(w.page.all().some((e) => e.props.to === TO)).toBe(true);
  };

  test("another tab's box settles it first: this tab says that it arrived", async () => {
    const { w: one } = await refreshed();
    // the tabs look at different times
    await vi.advanceTimersByTimeAsync(7_000);
    const { w: two } = await opened();
    s.mined = true;
    await one.wait(CHECK);
    heard();
    await two.draw();
    held(two);
    s.orders[0]!.status = "landed";
    await one.wait(14_000);
    expect(s.went).toEqual([TO]);
    heard();
    await two.draw();
    says(two);
    await two.wait(2 * CHECK);
    says(two);
    expect(s.went).toHaveLength(1);
  });

  test("its order page settles it while another tab shows the box: that tab says so", async () => {
    await left();
    const { w } = await opened();
    held(w);
    s.orders[0]!.status = "landed";
    s.query = `tx=${hash}`;
    await (await tab()).orderPage();
    heard();
    await w.draw();
    says(w);
    expect(s.went).toEqual([]);
  });

  test.each(["put away", "closed"])("%s in another tab: not said to have arrived", async (how) => {
    await left();
    const { w } = await opened();
    held(w);
    const { journal } = await tab();
    if (how === "closed") journal.settleEntry("ord_1", undefined, "closed");
    else journal.setAside("ord_1");
    heard();
    await w.draw();
    expect(w.shown()).toBe(false);
    expect(w.page.text()).not.toContain(ARRIVED);
  });

  test.each(["gone", "quoteless"] as const)(
    "the order is older than its quote is kept (%s): settled with a word on it, and nothing is held up",
    async (how) => {
      await left();
      s[how] = true;
      vi.setSystemTime(Date.now() + 3 * DAY - 60_000);
      const { w: before } = await opened();
      held(before);
      before.close();
      vi.setSystemTime(Date.now() + 2 * 60_000);
      const { t, w } = await opened();
      expect(w.shown()).toBe(false);
      expect(free(w)).toBe(true);
      // an order that is still kept has its page, and is not said to be gone
      const kept = how === "quoteless";
      expect(w.page.text().includes("is no longer kept here")).toBe(!kept);
      expect(w.page.text().includes("was not matched to that order")).toBe(kept);
      expect(w.page.all().some((e) => e.props.to === "/order/ord_1")).toBe(kept);
      expect(w.page.text()).toContain("ord_1");
      expect(w.page.text()).not.toContain(ARRIVED);
      expect(t.journal.readEntry("ord_1")).toMatchObject({
        settled: true,
        end: kept ? "unmatched" : "unkept",
      });
      expect(s.went).toEqual([]);
    },
  );

  test("the order page says it too, unless its address already does", async () => {
    await left();
    const says = async () => {
      const p = await (await tab()).orderPage();
      const own = p.all().some((e) => e.props.onOrderPage === true);
      return own || p.text().includes("This load payment is not finished");
    };
    expect(await says()).toBe(true);
    s.query = `tx=${hash}`;
    expect(await says()).toBe(false);
  });
});

describe("loading a card from its page", () => {
  test("another wallet than the payer's: it is told which wallet to use, not that the order is unknown", async () => {
    s.notPayer = true;
    const p = await (await tab()).load();
    const error = p.all().find((e) => e.props.error instanceof Error)?.props.error as Error;
    expect(error.message).toContain("Only the wallet that paid for this card can load it");
    expect(error.message).toContain("the wallet that paid the batch");
    expect(error.message).not.toContain("not found");
  });
  test("the Provider's rules cannot be read: a load is neither built nor signed", async () => {
    s.catalog = { state: "error", error: new Error("no answer") };
    const p = await (await tab()).cardPage();
    expect(p.button("Load the card")?.props.disabled).toBe(true);
    s.catalog = null;
    const built = await (await tab()).load();
    expect(built.button(SIGN.load)?.props.disabled).toBe(false);
    s.catalog = { state: "error", error: new Error("no answer") };
    await built.settle();
    expect(built.button(SIGN.load)?.props.disabled).toBe(true);
  });
});

describe("an earlier payment is matched while the buyer is at the next one", () => {
  const TO = `/order/ord_1?tx=${hash}`;
  const type = (p: Page, value: string) =>
    p.act(
      p.all().find((e) => e.props.type === "email"),
      "onChange",
      { target: { value } },
    );
  const email = (p: Page) => p.all().find((e) => e.props.type === "email")?.props.value;
  const arrived = (p: Page) => {
    expect(s.went).toEqual([]);
    expect(p.text()).toContain("Your earlier payment has arrived");
    expect(p.all().some((e) => e.props.to === TO)).toBe(true);
  };
  const paid = async () => {
    const p = await (await tab()).checkout();
    await p.act(p.button(SIGN.checkout), "onClick");
    expect(s.went).toEqual([TO]);
    s.went = [];
  };

  test("the form has the second recipient: it stays, and the page says that the first arrived", async () => {
    await paid();
    const t = await tab();
    const w = await t.withBox(await t.checkoutPage());
    await type(w.page, "second@example.com");
    await w.draw();
    expect(w.page.button("Get a quote")?.props.disabled).toBe(true);
    s.orders[0]!.status = "landed";
    await w.wait(20_000);
    arrived(w.page);
    expect(email(w.page)).toBe("second@example.com");
    expect(w.page.button("Get a quote")?.props.disabled).toBe(false);
  });

  test("a top-up from another chain was opened: the page is not left", async () => {
    await paid();
    const t = await tab();
    const w = await t.withBox(await t.checkoutPage());
    const panel = w.page.all().find((e) => typeof e.props.onUsed === "function");
    (panel?.props.onUsed as () => void)();
    await w.draw();
    s.orders[0]!.status = "landed";
    await w.wait(20_000);
    arrived(w.page);
  });

  /** This tab holds the quote of a second order; the first one is paid in another tab. */
  const second = async () => {
    const first = await (await tab()).checkout();
    s.orders[0]!.status = "landed";
    const t = await tab();
    const b = await t.checkout();
    expect(s.orders).toHaveLength(2);
    s.orders[0]!.status = "built";
    const w = await t.withBox(b);
    await first.act(first.button(SIGN.checkout), "onClick");
    expect(s.went).toEqual([TO]);
    s.went = [];
    // the browser tells this tab, whose hooks were not the ones that listened last
    heard();
    await w.draw();
    expect(w.shown()).toBe(true);
    expect(b.button(SIGN.checkout)).toBeUndefined();
    return w;
  };

  test("the page holds a quote for another order: it is held up, then offered again", async () => {
    const w = await second();
    s.orders[0]!.status = "landed";
    await w.wait(20_000);
    arrived(w.page);
    expect(w.page.button(SIGN.checkout)?.props.disabled).toBe(false);
    await w.page.act(w.page.button(SIGN.checkout), "onClick");
    expect(s.prompts).toEqual(["ord_1", "ord_2"]);
  });

  test("the buyer puts the first one aside: the quote for the other order stays", async () => {
    const w = await second();
    expect(w.aside()?.label).toBe("Buy another card as well");
    w.aside()?.onClick();
    await w.draw();
    expect(w.shown()).toBe(false);
    expect(w.page.text()).toContain("ord_2");
    expect(w.page.button(SIGN.checkout)?.props.disabled).toBe(false);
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

describe("the wallet never answers after a refresh", () => {
  /** A batch that was signed on /checkout, and the page opened afresh with a silent wallet. */
  const back = async (status: string) => {
    s.wait = () => new Promise(() => undefined);
    const p = await (await tab()).checkout();
    await p.act(p.button("Pay and sign"), "onClick");
    s.silent = true;
    const t = await tab();
    const w = await t.withBox(await t.checkoutPage());
    (s.orders[0] as Order).status = status;
    await w.wait(40_001);
    return { t, w };
  };

  test("the server has the payment: the page leads to the order", async () => {
    const { t, w } = await back("landed");
    expect(t.journal.readEntry("ord_1")?.settled).toBeTruthy();
    expect(s.went.at(-1)).toContain("/order/ord_1");
    expect(s.prompts).toEqual(["ord_1"]);
    w.close();
  });

  test.each(["built", "expired"])("the order is %s: another card can be bought", async (status) => {
    const { w } = await back(status);
    expect(w.shown()).toBe(true);
    expect(w.aside()?.label).toBe("Buy another card instead");
    expect(s.prompts).toEqual(["ord_1"]);
    w.close();
  });
});

describe("the wallet answers late after a refresh", () => {
  const paid = { status: "success", receipts: [receipt] };
  const failed = { status: "failure", statusCode: 400, receipts: [] };
  const back = async (answer: object) => {
    s.wait = () => new Promise(() => undefined);
    const p = await (await tab()).checkout();
    await p.act(p.button("Pay and sign"), "onClick");
    s.late = answer;
    const t = await tab();
    return { t, w: await t.withBox(await t.checkoutPage()) };
  };

  test("paid: it is written down, and the box says so before the server does", async () => {
    const { t, w } = await back(paid);
    await w.wait(40_001);
    expect(t.journal.readEntry("ord_1")?.steps).toMatchObject([{ state: "confirmed", hash }]);
    expect(w.aside()?.label).toBe("Buy another card as well");
    w.close();
  });

  test("failed: nothing was paid, and the form is free again", async () => {
    const { t, w } = await back(failed);
    await w.wait(40_001);
    expect(t.journal.readEntry("ord_1")).toBeNull();
    expect(w.shown()).toBe(false);
    w.close();
  });

  test("a payment the server settled first stays settled", async () => {
    const { t, w } = await back(failed);
    (s.orders[0] as Order).status = "landed";
    await w.wait(11_000);
    expect(t.journal.readEntry("ord_1")?.settled).toBe(true);
    await w.wait(40_001);
    expect(t.journal.readEntry("ord_1")?.settled).toBe(true);
    expect(s.prompts).toEqual(["ord_1"]);
    w.close();
  });

  test("a top-up from another chain has no server to ask: the late answer finishes it", async () => {
    s.wait = () => new Promise(() => undefined);
    s.orders.push({ id: "top_1", status: "built", lockedUntil: Date.now() + 900_000 });
    void (await tab()).send("top_1", "topup");
    await pause();
    s.late = paid;
    const t = await tab();
    const { refreshPayment } = await import("./paySend");
    void refreshPayment("top_1");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.journal.readEntry("top_1")?.steps).toMatchObject([{ state: "confirmed", hash }]);
    expect(s.prompts).toEqual(["top_1"]);
  });
});

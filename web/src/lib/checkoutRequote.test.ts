import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mount } from "./testHooks";

// A price lock that ends while nobody is at the page: every quote takes a slot of the Provider's daily card limit.
const LOCK_MS = 15 * 60_000;
const s = vi.hoisted(() => ({ quotes: 0, fail: false, closed: false, quote: {} as object }));
const BUYER = "0x1111111111111111111111111111111111111111";
const SAFE = "0x2222222222222222222222222222222222222222";

vi.mock("react", async (real) => (await import("./testHooks")).hooks(await real()));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: BUYER, chainId: 4663, isConnected: true }),
  useBalance: () => ({}),
  useReadContract: () => ({}),
  useSwitchChain: () => ({ switchChain: () => undefined }),
}));
vi.mock("wagmi/actions", () => ({ getCapabilities: async () => ({}) }));
vi.mock("./wagmi", () => ({ wagmiConfig: {}, explorerFor: () => "" }));
vi.mock("../config", async (real) => {
  const c = await real<typeof import("../config")>();
  return { ...c, config: { ...c.config, feeSafe: SAFE } };
});
vi.mock("./pay", async (real) => ({
  ...(await real<typeof import("./pay")>()),
  checkPayment: () => ({ ok: { lines: [], totalOut: 0n } }),
}));
vi.mock("../kestrel/live/nav", () => ({
  Link: "a",
  useNavigate: () => () => undefined,
  useSearchParams: () => [new URLSearchParams()],
}));
const catalog = {
  state: "ready",
  data: {
    products: [
      {
        id: "p",
        network: "v",
        region: "us",
        minUsdMicros: "1000000",
        maxUsdMicros: "900000000",
        feeBps: 0,
        feeFlatMicros: "0",
      },
    ],
    payWith: ["USDG"],
  },
};
vi.mock("../kestrel/live/ProductList", () => ({ useCatalog: () => catalog }));
vi.mock("./account", () => ({ chosenOrg: () => null, sessionToken: () => null, orgApi: {} }));
vi.mock("./unfinished", () => ({
  useArrived: () => [],
  useStartedPayments: () => [],
  blocking: () => undefined,
}));
vi.mock("./api", async (real) => ({
  ...(await real<typeof import("./api")>()),
  api: {
    quote: async () => {
      s.quotes += 1;
      if (s.closed) throw new ApiError("Closed to new orders.", 503, "CLOSED");
      if (s.fail) throw new Error("No quote right now.");
      return {
        orderId: `ord_${s.quotes}`,
        calls: [],
        fees: { totalMicros: "0" },
        lockedUntil: new Date(Date.now() + LOCK_MS).toISOString(),
        ...s.quote,
      };
    },
  },
}));
const { ApiError } = await import("./api");
const { Checkout } = await import("../kestrel/live/Checkout");
const { CardTerms } = await import("../kestrel/live/BuyParts");

beforeEach(() => {
  vi.useFakeTimers();
  s.quotes = 0;
  s.fail = false;
  s.closed = false;
  s.quote = {};
});
afterEach(() => vi.useRealTimers());

async function reviewing() {
  const p = mount(Checkout, undefined as never, () => vi.advanceTimersByTimeAsync(0));
  await p.settle();
  const field = (k: string, v: string) => p.all().find((e) => e.props[k] === v);
  await p.act(field("type", "email"), "onChange", { target: { value: "a@example.com" } });
  await p.act(field("autoComplete", "name"), "onChange", { target: { value: "Ann Bee" } });
  await p.act(
    p.all().find((e) => e.type === "form"),
    "onSubmit",
    { preventDefault: () => undefined },
  );
  const lockEnds = async (times = 1) => {
    for (let n = 0; n < times; n++) {
      await vi.advanceTimersByTimeAsync(LOCK_MS + 500);
      await p.settle();
    }
  };
  return { ...p, lockEnds };
}

test("a review page left open quotes again once, then says the price has expired", async () => {
  const p = await reviewing();
  expect(s.quotes).toBe(1);
  expect(p.button("Pay and sign")?.props.disabled).toBe(false);
  await p.lockEnds();
  expect(s.quotes).toBe(2);
  expect(p.button("Pay and sign")?.props.disabled).toBe(false);
  await p.lockEnds(4);
  expect(s.quotes).toBe(2);
  expect(p.button("Pay and sign")?.props.disabled).toBe(true);
  expect(p.text()).toContain("This price has expired");
});

test("a fresh price asked for by the buyer can be paid, and is renewed once again", async () => {
  const p = await reviewing();
  await p.lockEnds(2);
  await p.act(p.button("Get a fresh price"), "onClick");
  expect(s.quotes).toBe(3);
  expect(p.button("Get a fresh price")).toBeUndefined();
  expect(p.button("Pay and sign")?.props.disabled).toBe(false);
  await p.lockEnds(3);
  expect(s.quotes).toBe(4);
  expect(p.button("Get a fresh price")).toBeDefined();
});

test("an automatic quote that fails leaves the form, ready to ask again", async () => {
  const p = await reviewing();
  s.fail = true;
  await p.lockEnds(3);
  expect(s.quotes).toBe(2);
  expect(p.button("Pay and sign")).toBeUndefined();
  expect(p.button("Get a quote")?.props.disabled).toBe(false);
});

test("the card's terms come before the pay button", async () => {
  const p = await reviewing();
  const at = p.all().findIndex((e) => e.type === CardTerms);
  expect(at).toBeGreaterThan(-1);
  expect(at).toBeLessThan(p.all().indexOf(p.button("Pay and sign")!));
});

test("paid with ETH: the USDG that the second payment needs is said before the first", async () => {
  s.quote = {
    pay: { asset: "ETH", amount: "5000000000000000", decimals: 18 },
    ethUsdPrice8: "300000000000",
    fees: {
      cardMicros: "50000000",
      providerFeeMicros: "10000000",
      relayFeeMicros: "40000",
      kestrelFeeMicros: "0",
      totalMicros: "10040000",
    },
    topupRequired: true,
    topupEstimate: { providerMicros: "50100000", kestrelFeeMicros: "750000" },
  };
  const p = await reviewing();
  const text = p.text();
  expect(text).toContain("in USDG on Robinhood Chain, not in ETH");
  expect(text).toMatch(/Your wallet will need about 50\.85 USDG plus the bridge fee/);
  expect(text.indexOf("not in ETH")).toBeLessThan(text.indexOf("Pay and sign"));
  s.quote = { ...s.quote, pay: { asset: "USDG", amount: "10040000", decimals: 6 } };
  expect((await reviewing()).text()).not.toContain("not in ETH");
});

test("closed to new orders: said in plain words, and nothing was charged", async () => {
  s.closed = true;
  const p = await reviewing();
  expect(p.all().map((e) => (e.props.error as Error)?.message)).toContain(
    "Kestrel is not taking orders right now. Nothing was charged.",
  );
});

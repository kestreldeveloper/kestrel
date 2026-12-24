import { encodeFunctionData, type Hex, pad, parseAbi } from "viem";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Checkout } from "./api";
import { mount } from "./testHooks";

// The address can name a payment (`?paying=`): the card page must not wait for one that is not its own.
const BUYER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x3333333333333333333333333333333333333333";
const SAFE = "0x2222222222222222222222222222222222222222";
const DEP = "0x4cd00e387622c35bddb9b4c962c136462338bc31";
const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
const LINKED = "ord_" + "a".repeat(32);
const CARD = "ord_" + "c".repeat(32);
const s = vi.hoisted(() => ({ order: (async () => null) as () => Promise<unknown> }));

vi.mock("react", async (real) => (await import("./testHooks")).hooks(await real()));
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: BUYER, chainId: 4663, isConnected: true }),
  useBalance: () => ({}),
  useReadContract: () => ({}),
}));
vi.mock("wagmi/actions", () => ({ getCapabilities: async () => ({}) }));
vi.mock("./wagmi", () => ({ wagmiConfig: {}, explorerFor: () => "" }));
vi.mock("../config", async (real) => {
  const c = await real<typeof import("../config")>();
  return { ...c, config: { ...c.config, feeSafe: SAFE } };
});
vi.mock("./api", async (real) => ({
  ...(await real<typeof import("./api")>()),
  api: { checkout: () => s.order(), catalog: async () => ({ products: [] }) },
}));
const { ApiError } = await import("./api");
const { CardTopupPanel } = await import("../kestrel/live/CardTopupPanel");

const load = (card: string, depositor: string, status = "built") => ({
  orderId: LINKED,
  status,
  leg: "topup",
  parentOrderId: card,
  calls: [
    {
      to: DEP,
      data: encodeFunctionData({
        abi: parseAbi([
          "function depositErc20(address depositor, address token, uint256 amount, bytes32 id)",
        ]),
        functionName: "depositErc20",
        args: [depositor as Hex, USDG, 1n, pad("0x01", { size: 32 })],
      }),
      value: "0",
    },
  ],
});
const card = {
  orderId: CARD,
  status: "fulfilled",
  fees: { cardMicros: "50000000" },
  progress: { status: "fulfilled", leg: "card", supportId: null, topup: { available: true } },
} as unknown as Checkout;

const stored = new Map<string, string>();
beforeEach(() => {
  stored.clear();
  vi.stubGlobal("window", {
    location: { href: "", search: `?paying=${LINKED}`, pathname: `/order/${CARD}` },
    localStorage: {
      get length() {
        return stored.size;
      },
      key: (n: number) => [...stored.keys()][n] ?? null,
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
      removeItem: (k: string) => void stored.delete(k),
    },
  });
});
async function page() {
  const p = mount(CardTopupPanel, { card }, () => new Promise((r) => setTimeout(r, 2)));
  await p.settle();
  return { ...p, box: () => p.all().find((e) => e.props.entry) };
}

describe("a card page opened with a payment in its address", () => {
  test("someone else's open order does not hold up loading the card", async () => {
    for (const o of [load(CARD, OTHER), load("ord_" + "d".repeat(32), BUYER)]) {
      s.order = async () => o;
      const p = await page();
      expect(p.box()).toBeUndefined();
      expect(p.button("Load the card")?.props.disabled).toBe(false);
    }
  });

  test("an order that does not exist does not either", async () => {
    s.order = async () => {
      throw new ApiError("Order not found.", 404);
    };
    const p = await page();
    expect(p.button("Load the card")?.props.disabled).toBe(false);
  });

  test("a load of this card from this wallet is checked, never offered again", async () => {
    s.order = async () => load(CARD, BUYER);
    const p = await page();
    expect(p.box()).toBeDefined();
    expect(p.button("Load the card")).toBeUndefined();
  });

  test("a payment this browser has a record of is honoured, even an unreadable one", async () => {
    stored.set(`kestrel.pay.${LINKED}`, "{broken");
    s.order = async () => load(CARD, OTHER);
    const p = await page();
    expect(p.box()).toBeDefined();
    expect(p.button("Load the card")).toBeUndefined();
  });

  test("while it cannot be looked up nothing is offered but to try again", async () => {
    s.order = async () => {
      throw new ApiError("The Kestrel API cannot be reached.", 0);
    };
    const p = await page();
    expect(p.button("Load the card")).toBeUndefined();
    s.order = async () => load(CARD, OTHER);
    await p.act(
      p.all().find((e) => e.props.retry),
      "retry",
    );
    expect(p.button("Load the card")?.props.disabled).toBe(false);
  });
});

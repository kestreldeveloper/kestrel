import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Checkout } from "./api";
import type { DecodedBatch } from "./decode";

// The pages as a connected buyer sees them, with and without a fee Safe in the site's configuration.
const SAFE = "0x00000000000000000000000000000000000fee05";
const site = vi.hoisted(() => ({
  feeSafe: undefined as string | undefined,
  /** Instead of the catalogue with its one card. */
  catalog: undefined as object | undefined,
}));
vi.mock("../config", async (original) => {
  const m = await original<typeof import("../config")>();
  const config = Object.defineProperty({ ...m.config }, "feeSafe", { get: () => site.feeSafe });
  return { ...m, config };
});
vi.mock("wagmi", () => ({
  useAccount: () => ({
    address: "0x1111111111111111111111111111111111111111",
    chainId: 4663,
    isConnected: true,
  }),
  useBalance: () => ({}),
  useReadContract: () => ({}),
  useSwitchChain: () => ({}),
}));
vi.mock("wagmi/actions", () => ({}));
vi.mock("./wagmi", () => ({ wagmiConfig: {}, explorerFor: () => "" }));
vi.mock("../kestrel/live/WalletButton", () => ({ WalletButton: () => null }));
vi.mock("../kestrel/live/TopupPanel", () => ({ TopupPanel: () => null }));
vi.mock("../kestrel/live/ProductList", async (original) => ({
  ...(await original<object>()),
  useCatalog: () =>
    site.catalog ?? {
      state: "ready",
      data: {
        products: [
          {
            id: "p1",
            network: "Visa",
            region: "US",
            minUsdMicros: "10000000",
            maxUsdMicros: "500000000",
            feeBps: 300,
            feeFlatMicros: "100000",
            expiryMonths: 12,
            applePay: true,
            rules: "No cash withdrawals.",
          },
        ],
      },
    },
}));

const NONE = "no fee Safe address configured";
const fees = {
  cardMicros: "50000000",
  providerFeeMicros: "1600000",
  relayFeeMicros: "40000",
  kestrelFeeMicros: "750000",
  totalMicros: "52390000",
};
const card = {
  orderId: "ord_1",
  status: "issued",
  fees,
  calls: [],
  topupRequired: true,
  progress: {
    status: "issued",
    leg: "card",
    supportId: null,
    topup: { due: true, available: true, latest: null },
  },
} as unknown as Checkout;

/** The button with this label, as markup. */
const button = (html: string, label: string) =>
  html.match(/<button[^>]*>[^<]*/g)?.find((b) => b.endsWith(label)) ?? "";

beforeEach(() => {
  site.feeSafe = undefined;
  site.catalog = undefined;
  vi.stubGlobal("window", { location: { search: "", pathname: "/checkout", href: "" } });
});

describe("a site with no fee Safe takes no payment", () => {
  test("checkout: no quote is offered, and the page says why", async () => {
    const { Checkout } = await import("../kestrel/live/Checkout");
    const html = () => renderToStaticMarkup(createElement(Checkout));
    expect(html()).toContain(NONE);
    expect(button(html(), "Get a quote")).toContain("disabled");
    site.feeSafe = SAFE;
    expect(html()).not.toContain(NONE);
    expect(button(html(), "Get a quote")).not.toContain("disabled");
  });
  test("card load: no payment is built, and the panel says why", async () => {
    const { CardTopupPanel } = await import("../kestrel/live/CardTopupPanel");
    const html = () => renderToStaticMarkup(createElement(CardTopupPanel, { card }));
    expect(html()).toContain(NONE);
    expect(button(html(), "Load the card")).toContain("disabled");
    site.feeSafe = SAFE;
    expect(html()).not.toContain(NONE);
    expect(button(html(), "Load the card")).not.toContain("disabled");
  });
  test("bulk: the page says why, and the check refuses a payment even with no fee line", async () => {
    const { Bulk } = await import("../kestrel/live/Bulk");
    const { verifyBulk } = await import("./bulk");
    const org = { orgId: "org_1", token: "" };
    const html = () => renderToStaticMarkup(createElement(Bulk, { org, canBuy: true }));
    expect(html()).toContain(NONE);
    site.feeSafe = SAFE;
    expect(html()).not.toContain(NONE);
    const payment = { calls: [], total: "0", fee: "0", rows: [] } as never;
    const allowed = { buyer: "", usdg: "", depositories: [], feeSafe: "" };
    expect(() => verifyBulk(payment, allowed)).toThrow(NONE);
  });
});

describe("before a card is loaded", () => {
  const html = async (props: object) => {
    site.feeSafe = SAFE;
    const { CardTopupPanel } = await import("../kestrel/live/CardTopupPanel");
    return renderToStaticMarkup(createElement(CardTopupPanel, { card: { ...card, ...props } }));
  };
  test("the Provider's rules for this card stand above the button", async () => {
    const page = await html({ productId: "p1" });
    expect(page).toContain("No cash withdrawals.");
    expect(page.indexOf("No cash withdrawals.")).toBeLessThan(
      page.indexOf("Load the card</button>"),
    );
  });
  test("a card whose rules are not known says so", async () => {
    expect(await html({})).toContain("could not be shown");
  });
  test("the rules are still loading: no load is built yet", async () => {
    site.catalog = { state: "loading" };
    const page = await html({ productId: "p1" });
    expect(page).toContain("Loading the Provider");
    expect(page).not.toContain("could not be shown");
    expect(button(page, "Load the card")).toContain("disabled");
  });
  test("the rules cannot be read: no load is built, and they can be asked for again", async () => {
    site.catalog = { state: "error", error: new Error("no answer"), reload: () => undefined };
    const page = await html({ productId: "p1" });
    expect(page).toContain("no answer");
    expect(button(page, "Try again")).not.toBe("");
    expect(button(page, "Load the card")).toContain("disabled");
  });
  test("a card type that has left the catalogue: its owner is warned and can still load it", async () => {
    const page = await html({ productId: "retired" });
    expect(page).toContain("could not be shown");
    expect(button(page, "Load the card")).not.toContain("disabled");
  });
  test("a card that cannot be loaded now shows neither", async () => {
    const progress = { ...card.progress, topup: { due: false, available: false, latest: null } };
    const page = await html({ productId: "p1", progress });
    expect(page).not.toContain("No cash withdrawals.");
    expect(button(page, "Load the card")).toBe("");
  });
});

describe("fee lines that do not add up", () => {
  const lines = { lines: [], totalOut: 0n } as unknown as DecodedBatch;
  test("no decoded payment is given to the page, so nothing can be signed", async () => {
    const { checkPayment } = await import("./pay");
    const read = vi.fn(() => lines);
    const off = { ...fees, totalMicros: "52390001" };
    expect(checkPayment({ feeSafe: SAFE, fees: off }, read)).toEqual({
      refused: expect.stringContaining("do not add up"),
    });
    expect(read).not.toHaveBeenCalled();
    expect(checkPayment({ feeSafe: SAFE, fees }, read)).toEqual({ ok: lines });
  });
  test("the first payment of a two-step card leaves the card amount out, as the fee table does", async () => {
    const { checkPayment } = await import("./pay");
    const first = { ...fees, totalMicros: "2390000" };
    expect(checkPayment({ feeSafe: SAFE, fees: first, cardLater: true }, () => lines)).toEqual({
      ok: lines,
    });
    expect(checkPayment({ feeSafe: SAFE, fees: first }, () => lines)).toHaveProperty("refused");
  });
  test("lines that are not amounts are refused, not thrown", async () => {
    const { checkPayment } = await import("./pay");
    const bad = { ...fees, relayFeeMicros: "x" };
    expect(checkPayment({ feeSafe: SAFE, fees: bad }, () => lines)).toHaveProperty("refused");
  });
});

describe("the price lock text", () => {
  const ended = async (props: { ended?: string }) => {
    const { LockCountdown } = await import("../kestrel/live/Countdown");
    const until = "2020-01-01T00:00:00.000Z";
    return renderToStaticMarkup(createElement(LockCountdown, { until, asset: "USDG", ...props }));
  };
  test("says a new quote is coming only where the page gets one", async () => {
    expect(await ended({})).not.toContain("new quote");
    expect(await ended({ ended: "Getting a new quote." })).toContain("Getting a new quote.");
  });
  test("the load panel says what the buyer can do", async () => {
    const { LOAD_LOCK_ENDED } = await import("../kestrel/live/CardTopupPanel");
    const html = await ended({ ended: LOAD_LOCK_ENDED });
    expect(html).toContain("can no longer be signed");
    expect(html).not.toContain("Getting");
  });
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Checkout } from "./api";
import { decodeCardTopup } from "./cardTopup";

// The order page when the server keeps the order and not its quote: every card of a batch, and any order after 3 days.

const { BUYER, SAFE, s } = vi.hoisted(() => ({
  BUYER: "0x1111111111111111111111111111111111111111",
  SAFE: "0x00000000000000000000000000000000000fee05",
  s: { order: {} as object, catalog: {} as object },
}));
vi.mock("../config", async (real) => {
  const c = await real<typeof import("../config")>();
  return { ...c, config: { ...c.config, feeSafe: SAFE } };
});
vi.mock("wagmi", () => ({
  useAccount: () => ({ address: BUYER, chainId: 4663, isConnected: true }),
  useBalance: () => ({}),
  useReadContract: () => ({}),
}));
vi.mock("wagmi/actions", () => ({}));
vi.mock("./wagmi", () => ({ wagmiConfig: {}, explorerFor: () => "" }));
vi.mock("./useApi", async (real) => ({
  ...(await real<object>()),
  useApi: () => ({ state: "ready", data: s.order, reload: async () => undefined }),
}));
vi.mock("../kestrel/live/ProductList", () => ({
  useCatalog: () => ({
    state: "ready",
    data: {
      products: [{ id: "visa_online", rules: "Online use only.", ...s.catalog }],
      ...s.catalog,
    },
  }),
}));
const { Order } = await import("../kestrel/live/Order");

type Load = NonNullable<NonNullable<Checkout["progress"]>["topup"]>;
const stored = (status: string, topup: Partial<Load> = {}): Checkout => ({
  orderId: "ord_1",
  productId: "visa_online",
  status,
  quoteExpired: true,
  // the clock of this computer may be behind the server's
  lockedUntil: new Date(Date.now() + 60_000).toISOString(),
  fees: {
    cardMicros: "50000000",
    providerFeeMicros: "10000000",
    relayFeeMicros: "40000",
    kestrelFeeMicros: "750000",
    totalMicros: "10790000",
  },
  pay: { asset: "USDG", amount: "10790000", decimals: 6 },
  relayRequestId: "0x1",
  calls: [],
  leg: "card",
  topupRequired: true,
  progress: {
    status,
    leg: "card",
    supportId: null,
    topup: { due: false, available: false, credited: 0, latest: null, ...topup },
  },
});
const page = (order: Checkout) => {
  s.order = order;
  return renderToStaticMarkup(createElement(Order));
};
/** The buttons that lead to a payment; the page may have others (copy, print). */
const buttons = (html: string) =>
  [...html.matchAll(/<button[^>]*>([^<]*)/g)]
    .map((m) => m[1] ?? "")
    .filter((label) => /pay|load|sign|continue|buy/i.test(label));

beforeEach(() => {
  s.catalog = {};
  vi.stubGlobal("window", {
    location: { search: "", pathname: "/order/ord_1", href: "", origin: "https://site.test" },
  });
});

describe("an order without its quote", () => {
  test("issued: the card is loaded from here, under the Provider's rules", () => {
    const html = page(stored("issued", { due: true, available: true }));
    expect(buttons(html)).toEqual(["Load the card"]);
    expect(html).toContain("Online use only.");
    expect(html).not.toContain("Batch hash");
    expect(html).not.toContain("do not add up");
  });
  test("loaded before: it can be loaded again", () => {
    const html = page(stored("fulfilled", { available: true, credited: 1 }));
    expect(buttons(html)).toContain("Load the card");
    expect(html).toContain("load this card again");
  });
  test("not paid: no payment is offered and no price lock runs", () => {
    const html = page(stored("built"));
    expect(buttons(html)).toEqual([]);
    expect(html).toContain("It cannot be paid on this page.");
    expect(html).not.toContain("waiting for the buyer to sign");
    expect(html).not.toMatch(/Price locked|price lock/i);
  });
  test("a load payment is open: it is named, and no second one is offered", () => {
    const latest = { orderId: "ord_2", status: "landed" };
    const html = page(stored("issued", { latest }));
    expect(buttons(html)).toEqual([]);
    expect(html).toContain("ord_2 is landed");
  });
  test("under review: nothing to load yet", () => {
    const html = page(stored("review"));
    expect(buttons(html)).toEqual([]);
    expect(html).toContain("This order is being checked");
  });
  test.each(["refunded", "expired"])("%s: no load panel", (status) => {
    const html = page(stored(status));
    expect(buttons(html)).toEqual([]);
    expect(html).not.toContain("Load the card");
  });
  test("it never passes as a load payment to sign", () => {
    const card = stored("issued", { due: true, available: true });
    const leg = { ...stored("built"), leg: "topup" as const, parentOrderId: "ord_1" };
    const allowed = { buyer: BUYER, usdg: SAFE, depositories: [], feeSafe: SAFE };
    expect(() => decodeCardTopup(leg, card, allowed)).toThrow("no deposit id");
    expect(() => decodeCardTopup({ ...leg, depositId: "0x1" }, card, allowed)).toThrow();
  });
});

describe("what the buyer is told", () => {
  const SAVE = "Save this link: you need it to load the card";

  test("expired: it never says that nothing was charged", () => {
    const html = page(stored("expired"));
    expect(html).not.toMatch(/nothing was charged/i);
    expect(html).toContain("No payment was seen before the price lock ended");
    expect(html).toContain("do not pay again: contact support with this order id");
  });

  test("paid and not loaded: the link to keep, until the card is loaded", () => {
    for (const status of ["landed", "issued", "review"]) {
      const html = page(stored(status));
      expect(html).toContain(SAVE);
      expect(html).toContain("https://site.test/order/ord_1");
    }
    for (const status of ["built", "fulfilled", "refunded", "expired"])
      expect(page(stored(status))).not.toContain(SAVE);
  });

  test("a finished load payment points to the card's own order", () => {
    const load = { ...stored("fulfilled"), leg: "topup" as const, parentOrderId: "ord_card" };
    const html = page(load);
    expect(html).not.toContain("on this page");
    expect(html).toContain("open the card&#x27;s own order");
    expect(html).toContain('href="/order/ord_card"');
    expect(html).not.toContain(SAVE);
  });

  test("the load panel: USDG on Robinhood Chain, and about how much", () => {
    const open = { due: true, available: true };
    expect(page(stored("issued", open))).toContain("Loading is paid in USDG on Robinhood Chain");
    // $50 for a card with a $10 issue fee and a $0.10 flat load fee; the Kestrel fee was in the first payment
    s.catalog = { kestrelFeeBps: 150, feeBps: 0, feeFlatMicros: "10100000" };
    expect(page(stored("issued", open))).toMatch(/needs about 50\.10? USDG plus the bridge fee/);
    // a later load pays the Kestrel fee itself
    expect(page(stored("fulfilled", { available: true, credited: 1 }))).toMatch(
      /needs about 50\.85 USDG plus the bridge fee/,
    );
  });

  test("a load that is on its way asks for no more money, and a later one shows one figure", () => {
    s.catalog = { kestrelFeeBps: 150, feeBps: 0, feeFlatMicros: "10100000" };
    const topupEstimate = { providerMicros: "50100000", kestrelFeeMicros: "750000" };
    const show = (status: string, topup: Partial<Load>) =>
      page({ ...stored(status, topup), topupEstimate });
    const first = show("issued", { due: true, available: true });
    expect(first).toContain("Expected: about");
    expect(first).toContain("wallet needs");
    const sent = show("issued", { latest: { orderId: "ord_2", status: "landed" } });
    expect(sent).toContain("This page updates on its own");
    expect(sent).not.toMatch(/Expected: about|wallet needs/);
    const again = show("fulfilled", { available: true, credited: 1 });
    expect(again).toContain("wallet needs");
    expect(again).not.toContain("Expected: about");
  });
});

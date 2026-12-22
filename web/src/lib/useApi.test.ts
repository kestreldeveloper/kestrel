import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import * as useApi from "./useApi";

const down = new Error("The Kestrel API cannot be reached.");

describe("a poll that fails", () => {
  test("keeps the last good data and says the refresh failed", () => {
    const ready = { state: "ready" as const, data: { id: 1 } };
    expect(useApi.nextLoad(ready, { error: down })).toEqual({ ...ready, error: down });
  });
  test("a second failure still keeps it, and the next answer clears the error", () => {
    const stale = { state: "ready" as const, data: 1, error: down };
    expect(useApi.nextLoad(stale, { error: down })).toEqual(stale);
    expect(useApi.nextLoad(stale, { data: 2 })).toEqual({ state: "ready", data: 2 });
  });
  test("a first load that fails has nothing to keep", () => {
    expect(useApi.nextLoad({ state: "loading" }, { error: down })).toEqual({
      state: "error",
      error: down,
    });
  });
});

describe("the pages that poll", () => {
  const stale = (data: unknown) => ({ state: "ready", data, error: down, reload: async () => {} });
  const page = async (path: "Order" | "Status", data: unknown) => {
    vi.resetModules();
    vi.doMock("./useApi", () => ({ ...useApi, useApi: () => stale(data) }));
    vi.doMock("wagmi", () => ({
      useBlockNumber: () => ({ isPending: false, isError: false, data: 5n }),
    }));
    vi.doMock("wagmi/actions", () => ({}));
    vi.doMock("./wagmi", () => ({ wagmiConfig: {}, explorerFor: () => "" }));
    vi.doMock("../kestrel/live/CardTopupPanel", () => ({
      CardTopupPanel: () => "LOAD PANEL",
    }));
    vi.stubGlobal("window", { location: { search: "", pathname: "/order/ord_1", href: "" } });
    const m = (await import(`../kestrel/live/${path}.tsx`)) as Record<string, () => null>;
    const html = renderToStaticMarkup(createElement(m[path]!));
    vi.unstubAllGlobals();
    return html;
  };
  test("the order page keeps the load panel and says that it could not refresh", async () => {
    const html = await page("Order", {
      orderId: "ord_1",
      status: "issued",
      lockedUntil: "2026-12-21T00:00:00.000Z",
      fees: {
        cardMicros: "50000000",
        providerFeeMicros: "10000000",
        relayFeeMicros: "40000",
        kestrelFeeMicros: "0",
        totalMicros: "10040000",
      },
      calls: [],
      topupRequired: true,
    });
    expect(html).toContain("LOAD PANEL");
    expect(html).toContain("could not refresh");
  });
  test("the status page still shows a failed check as failed", async () => {
    const html = await page("Status", { v: { ok: true, products: [] }, ms: 5 });
    expect(html.match(/Unreachable/g)).toHaveLength(2);
    expect(html).toContain("Something is not answering");
  });
});

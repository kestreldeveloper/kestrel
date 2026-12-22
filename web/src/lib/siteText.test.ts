import { readFileSync } from "node:fs";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// What the public pages say about the live product. The sample workspace is described only by a build that has it.
type Page = ComponentType<Record<string, unknown>>;
const read = (p: string) => readFileSync(new URL(`../kestrel/${p}`, import.meta.url), "utf8");
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

/** The page at `path`, rendered as a build with or without VITE_DEMO=1 renders it. */
async function page(path: string, demo = false, anchor = "") {
  vi.resetModules();
  vi.stubEnv("VITE_DEMO", demo ? "1" : "");
  const { config } = await import("../config");
  config.kestrel = { ...config.kestrel, ReceiptAnchor: anchor };
  const Content = (await import("../kestrel/content.jsx")).default as Page;
  return renderToStaticMarkup(createElement(Content, { path }));
}
afterEach(() => vi.unstubAllEnvs());

const PAGES = [
  "/docs",
  "/developers",
  "/case-study",
  "/blog/provider-and-issuer",
  "/blog/first-payout",
  "/blog/bulk-payouts",
  "/blog/team-approvals",
  "/blog/card-rules",
  "/blog/payout-ledger",
];
const SAMPLE =
  /No account authentication, wallet signature|fictional names|simulate delivery|sample payout|sample batch|sample ledger|sample approvals|sample workspace|using sample data|sample in the workspace/i;
const FALSE = [
  /planned (checkout|quote|API|product|indexer|double-entry)/i,
  /proposed (double-entry|first release|plans)/i,
  /\/v1\/cards\b/,
  /non-reloadable/i,
  /ID \+ email|order ID and recipient email/i,
];

describe("the live site", () => {
  it.each(PAGES)("%s describes the real workspace, not a simulation", async (path) => {
    const t = text(await page(path));
    expect(t.length).toBeGreaterThan(500);
    expect(t).not.toMatch(SAMPLE);
    for (const re of FALSE) expect(t).not.toMatch(re);
  });

  it("says that payouts are real and sends testers to the developer sandbox", async () => {
    const html = await page("/docs");
    expect(text(html)).toContain("The workspace places real orders.");
    expect(html).toContain('href="/developers#sandbox"');
    expect(await page("/blog/first-payout")).toContain('href="/developers#sandbox"');
    expect(await page("/developers")).toContain('id="sandbox"');
  });

  it("calls receipt anchoring live only when the contract has an address", async () => {
    const live = /Every hour, the ReceiptAnchor contract records/;
    expect(text(await page("/docs"))).toMatch(/ReceiptAnchor contract, .* is not deployed yet/);
    expect(text(await page("/docs"))).not.toMatch(live);
    expect(text(await page("/docs", false, "0x" + "1".repeat(40)))).toMatch(live);
  });

  it("keeps the plan and home pages free of the same claims", () => {
    for (const f of ["pricing.html", "home.html"]) {
      const t = text(read(`template/${f}`));
      for (const re of [...FALSE, /Try a sample|Open sandbox/]) expect(t, f).not.toMatch(re);
    }
    expect(text(read("template/pricing.html"))).toContain("Order lookup");
  });

  it("names only API paths that the API serves", () => {
    const api = readFileSync(
      new URL("../../../app/src/modules/api/openapi.ts", import.meta.url),
      "utf8",
    ).replace(/\{\w+\}/g, "{id}");
    // served, but not part of the OpenAPI description (app/src/app.ts)
    const served = ["/v1/checkout/{id}/topup", "/v1/openapi.json"];
    for (const f of ["Docs.jsx", "Developers.jsx", "Features.jsx", "Roadmap.jsx"]) {
      const paths = [...read(f).matchAll(/\/v1\/[\w{}/.-]*\w\}?/g)].map((m) =>
        m[0].replace(/\{\w+\}/g, "{id}"),
      );
      expect(paths.length, f).toBeGreaterThan(0);
      for (const p of paths.filter((x) => !served.includes(x)))
        expect(api.includes(`'${p}'`), `${f} ${p}`).toBe(true);
    }
  });
});

it("a build with the sample workspace still describes it", async () => {
  const docs = text(await page("/docs", true));
  expect(docs).toMatch(SAMPLE);
  expect(docs).toContain("Try a sample payout");
  expect(docs).not.toContain("The workspace places real orders.");
  expect(text(await page("/blog/first-payout", true))).toContain("Create a sample payout");
});

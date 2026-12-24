import { readFileSync } from "node:fs";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DAILY_LIMITS, LOAD_WHERE, TWO_PAYMENTS } from "./batchFacts";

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

  it("says which coin comes from which chain, and promises neither activation nor Apple Pay", async () => {
    const roadmap = read("Roadmap.jsx");
    const all = await Promise.all(PAGES.map(async (p) => text(await page(p))));
    for (const t of [
      ...all,
      roadmap,
      ...["pricing.html", "home.html"].map((f) => text(read(`template/${f}`))),
    ]) {
      expect(t).not.toMatch(/USDC or USDT|(from|Bridge from) Base, Arbitrum, Ethereum or BNB/);
      const sentences = t.split(".");
      for (const [i, one] of sentences.entries())
        if (/\bactivat(ed|ion)/i.test(one))
          expect(sentences.slice(i, i + 3).join(".")).toMatch(/does not report activation/);
    }
    expect(all[0]).toMatch(/USDC from Base, Arbitrum or Ethereum, or USDT from BNB Chain/);
    const row = /Apple Pay \/ Google Pay(.*?)Provider fees/.exec(
      text(read("template/pricing.html")),
    );
    expect(row?.[1].trim()).toMatch(/^(Not available ?)+$/);
  });

  it("the catalogue answers with what the docs say it does", async () => {
    const said = "Browse products with their region, amounts, fees, expiry and provider rules";
    expect(text(await page("/docs"))).toContain(said);
    // the app's openapi.test.ts holds the answer itself to these fields
  });

  it("the bulk guide and the docs state the daily limits and the second payment of each card", async () => {
    for (const p of ["/docs", "/blog/bulk-payouts"]) {
      const t = text(await page(p));
      expect(t).toContain("at most 200 cards");
      for (const fact of [DAILY_LIMITS, TWO_PAYMENTS, LOAD_WHERE]) expect(t, p).toContain(fact);
    }
  });

  it("says how the cards of a batch are loaded, and never that one payment is enough", async () => {
    const dev = text(await page("/developers"));
    expect(dev).toMatch(
      /rows of GET \/v1\/orgs\/\{orgId\}\/batches\/\{batchId\}.*orderStatus issued/,
    );
    expect(await page("/developers")).toContain('id="create-order"');
    expect(dev).toContain("answers with quoteExpired and no calls");
    expect(text(await page("/docs"))).toContain("can load it again from its order page");
    for (const p of PAGES)
      expect(text(await page(p)), p).not.toMatch(/batch, through the API|cannot load a card/);
    const story = text(await page("/case-study"));
    expect(story).not.toMatch(/Fund once|Chosen asset/);
    expect(story).toContain("One USDG payment to issue, then one per card");
    expect(story).toContain("then load each card with its own payment");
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

const { launch, url: dev } = require("./screens.cjs");
const assert = require("node:assert/strict");
const path = require("node:path");
const url = process.env.SITE_URL || dev;
const pages = [
  "cards",
  "bulk",
  "approvals",
  "pools",
  "ledger",
  "team",
  "developers",
  "settings",
  "support",
  "overview",
];
const dashboard = (key) => "/dashboard" + (key === "overview" ? "" : "/" + key);
(async () => {
  const browser = await launch();
  try {
    for (const width of [1440, 390, 1081]) {
      const p = await browser.newPage({
        viewport: { width, height: 900 },
        reducedMotion: width === 390 ? "reduce" : "no-preference",
      });
      p.setDefaultTimeout(5000);
      const issues = [],
        docs = [];
      p.on("pageerror", (e) => issues.push(e.message));
      p.on("request", (r) => {
        if (r.resourceType() === "document") docs.push(r.url());
      });
      await p.goto(url + "/dashboard");
      await p.waitForSelector(".ws-overview");
      await p.evaluate(
        () =>
          (window.persisted = {
            nav: document.querySelector(".workspace-sidebar"),
            doc: document,
            top: document.querySelector(".workspace-topbar"),
          }),
      );
      const role = p.getByLabel("Preview role");
      await role.selectOption("Approver");
      const check = async (key) => {
        await p.waitForSelector('[data-page="' + key + '"]');
        const state = await p.evaluate(() => [
          !!window.persisted,
          document === window.persisted?.doc,
          document.querySelector(".workspace-sidebar") === window.persisted?.nav,
          document.querySelector(".workspace-topbar") === window.persisted?.top,
          document.querySelectorAll('nav[aria-label="Workspace"] [aria-current=page]').length,
          !document.querySelector(".workspace-sidebar.open"),
          document.documentElement.scrollWidth <= innerWidth,
          !document.querySelector(".loading-page"),
        ]);
        assert.deepEqual(state, [true, true, true, true, 1, true, true, true], key + " " + width);
        assert.equal(await role.inputValue(), "Approver");
      };
      if (width > 1080) {
        await p.getByRole("button", { name: "Collapse sidebar" }).click();
        await p.waitForTimeout(390);
        await p.screenshot({ path: path.join(__dirname, "results", "compact-" + width + ".png") });
      }
      for (const key of pages) {
        if (width < 1081)
          await p.getByRole("button", { name: "Open workspace navigation" }).click();
        await p.locator('nav[aria-label="Workspace"] a[href="' + dashboard(key) + '"]').click();
        await check(key);
      }
      await p.goBack();
      await check("support");
      await p.goForward();
      await check("overview");
      await p.locator('.ws-breakdown a[data-color="blue"]').click();
      await check("cards");
      assert.equal(await p.getByLabel("Filter payout status").inputValue(), "Awaiting funds");
      await p.keyboard.press("Control+k");
      await p.getByRole("searchbox").fill("Approv");
      await p.getByRole("searchbox").press("Enter");
      await check("approvals");
      await p.getByRole("link", { name: /View policy/ }).click();
      await check("settings");
      await p.getByRole("button", { name: "Search workspace" }).click();
      await p.locator(".ws-result").first().click();
      await check("overview");
      await p.locator(".ws-recent .text-link").click();
      await check("cards");
      assert.equal(await p.getByLabel("Filter payout status").inputValue(), "All");
      if (width > 1080) {
        await p.getByRole("button", { name: "Expand sidebar" }).click();
        await p.waitForTimeout(400);
        await check("cards");
      }
      assert.equal(docs.length, 1);
      assert.deepEqual(issues, []);
      console.log(
        "PASS",
        width,
        "same document, nav, header, role, back/forward, search, filters, and drawer. Documents requested",
        docs.length,
      );
      await p.close();
    }
  } finally {
    await browser.close();
  }
})();

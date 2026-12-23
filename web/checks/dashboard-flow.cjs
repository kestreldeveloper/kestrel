// Isolated Playwright regression tests for the locally running Vite app.
// Run from any folder with node /path/to/dashboard-flow.cjs [1440 900 390 320].
const assert = require("node:assert/strict");
const { launch, url } = require("./screens.cjs");

const app = url + "/dashboard";
const paths = [
  "",
  "cards",
  "bulk",
  "approvals",
  "pools",
  "ledger",
  "team",
  "developers",
  "settings",
  "support",
];
const route = (slug) => app + (slug ? "/" + slug : "");
const testName = "Sage Doe";
const email = "sage@example.test";
const batchName = "Sample design fees";
const btn = (el, name) => el.getByRole("button", { name, exact: typeof name === "string" });
const stateKey = "kestrel-workspace-v1";
const failures = [];
const completed = [];

async function check(browser, width) {
  let mobile = width < 810;
  const context = await browser.newContext({
    viewport: { width, height: width >= 900 ? 900 : 844 },
    reducedMotion: "reduce",
    hasTouch: true,
    isMobile: mobile,
    serviceWorkers: "block",
  });
  const p = await context.newPage();
  const report = (message) => console.log(width, message);
  const expect = (ok, reason) => {
    if (!ok) failures.push(width + " " + reason);
  };
  const loaded = async () => {
    await p.locator(".workspace main h1").waitFor();
    await p.evaluate(() => document.fonts.ready);
  };
  const navigate = async (slug) => {
    const response = await p.goto(route(slug));
    assert.equal(response.status(), 200);
    await loaded();
  };
  async function checkFits(tag) {
    const metrics = await p.evaluate(() => {
      const tooWide = [
        ...document.querySelectorAll(
          ".workspace main :is(h1,h2,h3,button,a,input,select,textarea),[role=dialog] :is(h2,button,input,select,textarea),.workspace-topbar :is(button,input,select)",
        ),
      ].flatMap((el) => {
        const { left, right, width } = el.getBoundingClientRect();
        if (!width || el.closest(".table-scroll") || el.closest("[hidden]")) return [];
        if (left >= -1 && right <= innerWidth + 1) return [];
        return [
          (el.textContent || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 65) +
            " at " +
            Math.round(left) +
            ".." +
            Math.round(right),
        ];
      });
      return {
        vw: innerWidth,
        overflow:
          Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - innerWidth,
        tooWide,
      };
    });
    expect(
      metrics.vw === width && metrics.overflow <= 1 && !metrics.tooWide.length,
      tag + " " + JSON.stringify(metrics),
    );
  }
  async function showMenu() {
    const button = btn(p, /Open workspace navigation/i);
    await button.tap();
    await p.locator(".workspace-sidebar.open").waitFor();
    await p.waitForFunction(
      () => document.querySelector(".workspace-sidebar").getBoundingClientRect().left >= -1,
    );
    expect(
      await p.evaluate(() => !!document.activeElement?.closest(".workspace-sidebar")),
      "menu did not move focus into its contents",
    );
  }
  const role = (value) => p.getByLabel("Preview role").selectOption(value);
  const stored = () => p.evaluate((key) => JSON.parse(localStorage.getItem(key)), stateKey);
  const waitStatus = (recipient, status) =>
    p.waitForFunction(
      ([k, who, s]) =>
        JSON.parse(localStorage.getItem(k))?.cards?.some((o) => o.email === who && o.status === s),
      [stateKey, recipient, status],
    );
  const dialog = p.getByRole("dialog");
  const checkOverview = async () => {
    const current = await stored();
    const sum = (cards) => cards.reduce((n, c) => n + c.amount, 0);
    const fmt = (n) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
    const reserved = sum(
      current.cards.filter((c) => !["Cancelled", "Rejected", "Refunded"].includes(c.status)),
    );
    const budget = p.locator(".ws-budget");
    assert(
      (await budget.innerText()).includes(fmt(current.policy.budget - reserved)),
      "budget must follow changes to sample orders",
    );
    const chart = p.getByRole("slider", { name: "Inspect payout activity" });
    await btn(p, "Cumulative").click();
    await chart.focus();
    await chart.press("End");
    assert(
      (await chart.getAttribute("aria-valuetext")).includes(fmt(sum(current.cards))),
      "cumulative chart matches browser-local data",
    );
    await chart.press("Home");
    assert(
      (await chart.getAttribute("aria-valuetext")).includes(
        fmt([...current.cards].sort((a, b) => a.created.localeCompare(b.created))[0].amount),
      ),
    );
    await chart.press("Escape");
    await btn(p, "Per payout").click();
    await btn(p, "Next card pool").click();
    const pool = p.locator(".ws-pool");
    assert((await pool.innerText()).includes(current.pools[1].name.toUpperCase()));
    await btn(p, "Previous card pool").click();
    assert((await pool.innerText()).includes(current.pools[0].name.toUpperCase()));
    if (mobile) await btn(p, "Search workspace").tap();
    else await p.keyboard.press("Control+k");
    const input = dialog.getByRole("searchbox");
    await input.fill("missing@example.test");
    await dialog.getByRole("status").waitFor();
    await checkFits("workspace search");
    const item = current.cards[0];
    await input.fill(item.email);
    await input.press("Enter");
    await dialog.getByText(item.id, { exact: true }).waitFor();
    await checkFits("search result");
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    report("workspace search, chart, pool controls and budget checked");
  };
  const checkCreate = async (amount, name, recipient) => {
    await btn(p, "New payout").click();
    assert(await btn(dialog, "Continue").isDisabled(), "a card is picked first");
    await btn(dialog, /US online card/).click();
    await checkFits("card picker");
    await btn(dialog, "Continue").click();
    await dialog.getByLabel("Cardholder name").fill(name);
    await dialog.getByLabel("Recipient email").fill(recipient);
    await dialog.getByLabel(/^Card value \(USD\)/).fill(String(amount));
    await checkFits("create form");
    await btn(dialog, "Review payout").click();
    await dialog.getByText(recipient, { exact: true }).waitFor();
    await checkFits("quote preview");
  };
  const download = async (label) => {
    const [file] = await Promise.all([p.waitForEvent("download"), btn(p, label).click()]);
    const stream = await file.createReadStream();
    let content = "";
    for await (const chunk of stream) content += chunk.toString("utf8");
    assert.equal(await file.failure(), null);
    return content;
  };
  p.setDefaultTimeout(9500);
  p.on("pageerror", (err) => expect(false, "unhandled JS error: " + err.message));
  p.on("response", (r) => {
    if (r.url().startsWith(url) && r.status() >= 400) expect(false, r.status() + " " + r.url());
  });
  await context.route("**/*", (route) => {
    const req = route.request(),
      dest = new URL(req.url());
    if (dest.origin === url && ["GET", "HEAD"].includes(req.method())) return route.continue();
    if (dest.protocol === "blob:" || dest.protocol === "data:") return route.continue();
    expect(false, "blocked unexpected " + req.method() + " request to " + dest.origin);
    return route.abort();
  });
  try {
    await navigate("");
    await p.waitForFunction((k) => Boolean(localStorage.getItem(k)), stateKey);
    const initial = await stored();
    assert(!initial.cards.some((c) => c.email.endsWith("@example.test")));
    mobile = await btn(p, /Open workspace navigation/i).isVisible();
    if (mobile) {
      await p.keyboard.press("Tab");
      expect(
        !(await p.evaluate(() => !!document.activeElement.closest(".workspace-sidebar"))),
        "keyboard focus entered a closed mobile sidebar",
      );
      await showMenu();
      await p.keyboard.press("Escape");
      await p.locator(".workspace-sidebar.open").waitFor({ state: "detached" });
      expect(
        await p.evaluate(() => document.body.style.overflow !== "hidden"),
        "scroll lock remained after menu closed",
      );
    }
    for (const slug of [...paths.slice(1), ""]) {
      if (mobile) await showMenu();
      const dest = route(slug);
      const link = p.locator('.workspace-sidebar nav a[href="' + new URL(dest).pathname + '"]');
      await Promise.all([p.waitForURL(dest), mobile ? link.tap() : link.click()]);
      await loaded();
      assert((await p.locator(".workspace-sidebar nav [aria-current=page]").count()) === 1);
      assert.equal(await link.getAttribute("aria-current"), "page");
      await checkFits(slug || "overview");
    }
    report("10 navigation targets checked" + (mobile ? ", including touch and Escape" : ""));
    if (await p.locator(".ws-overview").count()) await checkOverview();
    await role("Viewer");
    assert(await btn(p, "New payout").isDisabled());
    await role("Buyer");
    await checkCreate(75, testName, email);
    assert((await dialog.innerText()).includes("$77.25"), "illustrative fee total");
    if (width !== 1440) {
      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal((await stored()).cards.length, initial.cards.length);
      report("role preview, sample quote and cancellation checked");
      completed.push(width);
      return;
    }
    await btn(dialog, /Simulate funding & delivery/).click();
    await waitStatus(email, "Delivered");
    await dialog.waitFor({ state: "hidden" });
    assert.equal((await stored()).cards.length, initial.cards.length + 1);
    await p.reload();
    await loaded();
    assert((await stored()).cards.some((c) => c.email === email && c.status === "Delivered"));
    await navigate("cards");
    const search = p.getByLabel("Search payouts", { exact: true });
    const status = p.getByLabel("Filter payout status");
    await search.fill("sage@EXAMPLE.TEST");
    await status.selectOption("Pending approval");
    await p.getByText("No matching payouts", { exact: true }).waitFor();
    await status.selectOption("Delivered");
    const result = btn(p, /Sage Doe/i);
    await result.click();
    await dialog.getByText(email, { exact: true }).waitFor();
    await checkFits("payout details");
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert(
      await result.evaluate((el) => el === document.activeElement),
      "dialog focus restoration",
    );
    report(
      "viewer and buyer permissions, sample payout, persistence, filters and keyboard close checked",
    );
    await checkCreate(500, "Quinn Test", "quinn@example.test");
    await btn(dialog, "Request approval").click();
    await waitStatus("quinn@example.test", "Pending approval");
    await navigate("approvals");
    const request = p.locator("article").filter({ hasText: "Quinn Test" });
    await role("Buyer");
    assert(await btn(request, "Approve").isDisabled());
    await role("Approver");
    await btn(request, "Approve").click();
    await waitStatus("quinn@example.test", "Awaiting funds");
    await navigate("cards");
    await btn(p, /Quinn Test/i).click();
    await btn(dialog, /Simulate funding & delivery/).click();
    await waitStatus("quinn@example.test", "Delivered");
    await navigate("bulk");
    const csv = p.getByLabel("Recipient CSV");
    const header = "email,name,amount,costCenter,memo\r\n";
    const row = 'lee@example.test,Lee Smith,250,Design,"Logo, artwork"\r\n';
    await csv.fill(header + row + row);
    await btn(p, "Validate recipients").click();
    await p.getByText("Duplicate recipient email.", { exact: true }).waitFor();
    assert(await btn(p, "Request batch approval").isDisabled());
    await p.getByLabel("Batch name").fill(batchName);
    await csv.fill(header + row + "kim@example.test,Kim Test,300,Design,Type");
    await btn(p, "Validate recipients").click();
    await p.getByText("This batch requires approval.", { exact: true }).waitFor();
    await p.getByLabel(/Simulate one failed delivery/).check();
    await btn(p, "Request batch approval").click();
    await waitStatus("lee@example.test", "Pending approval");
    await navigate("approvals");
    await btn(p.locator("article").filter({ hasText: batchName }), "Approve batch").click();
    await waitStatus("kim@example.test", "Awaiting funds");
    await navigate("bulk");
    await btn(p, "Simulate approved batch funding").click();
    await waitStatus("lee@example.test", "Delivered");
    await waitStatus("kim@example.test", "Failed");
    await btn(p, "Simulate refund").click();
    await waitStatus("kim@example.test", "Refunded");
    report(
      "threshold approval, invalid/valid CSV, batch approval, partial failure and refund checked",
    );
    await navigate("ledger");
    await p.getByText(email, { exact: true }).waitFor();
    const rows = JSON.parse(await download("JSON"));
    assert(rows.some((r) => r.recipient === email && r.faceValue === 75));
    assert(rows.some((r) => r.recipient === "lee@example.test" && r.memo === "Logo, artwork"));
    assert(rows.some((r) => r.recipient === "kim@example.test" && r.status === "Refunded"));
    assert(rows.every((r) => ["Delivered", "Refunded"].includes(r.status)));
    const ledger = await download("CSV");
    assert(ledger.includes(email) && ledger.includes('"Logo, artwork"'));
    report("ledger JSON and CSV checked");
    await navigate("");
    if (await p.locator(".ws-overview").count()) await checkOverview();
    completed.push(width);
  } catch (err) {
    failures.push(width + " " + p.url() + " " + err.stack);
  } finally {
    await context.close();
  }
}

(async () => {
  const b = await launch();
  const widths =
    process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1440, 900, 390, 320];
  try {
    await Promise.all(widths.map((w) => check(b, w)));
  } finally {
    await b.close();
  }
  if (failures.length) {
    console.error(...failures.map((t) => t + "\n"));
    process.exitCode = 1;
  } else console.log("PASS. Isolated local contexts checked and discarded", completed.join(", "));
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

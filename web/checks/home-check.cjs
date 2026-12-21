const { launch, url } = require("./screens.cjs");
const fs = require("node:fs");
const dashboard = [
  "cards",
  "bulk",
  "approvals",
  "pools",
  "ledger",
  "team",
  "developers",
  "settings",
  "support",
].map((x) => "/dashboard/" + x);
const guides = [
  "provider-and-issuer",
  "first-payout",
  "bulk-payouts",
  "team-approvals",
  "card-rules",
  "payout-ledger",
].map((x) => "/blog/" + x);
const routes = [
  "/",
  "/pricing",
  "/blog",
  "/waitlist",
  "/docs",
  "/case-study",
  "/privacy",
  "/terms",
  "/dashboard",
  ...guides,
  ...dashboard,
];
const dest = ["/dashboard/cards", "/dashboard/bulk", "/docs#api"];
const finals = [".kf-receipt", ".kf-batch-total b", ".kf-response i:last-child"];
const issues = [],
  results = [];
function check(ok, ...desc) {
  if (!ok) issues.push(desc.join(" "));
}
async function suite(b, width) {
  const phone = width < 500;
  const p = await b.newPage({
    viewport: { width, height: phone ? 844 : 1000 },
    reducedMotion: "no-preference",
    hasTouch: phone,
    isMobile: phone,
    serviceWorkers: "block",
  });
  p.setDefaultTimeout(9500);
  const issue = (...d) => check(false, width, new URL(p.url()).pathname, ...d);
  p.on("pageerror", (e) => issue("JS error", e.message));
  p.on("response", (r) => {
    if (r.url().startsWith(url) && r.status() >= 400) issue(r.status(), new URL(r.url()).pathname);
  });
  p.on("requestfailed", (r) => {
    if (r.url().startsWith(url) && r.failure()?.errorText !== "net::ERR_ABORTED")
      issue("asset", new URL(r.url()).pathname, r.failure()?.errorText);
  });
  const guard = (ok, ...desc) => {
    if (!ok) issue(...desc);
  };
  const go = async (path) => {
    if (path !== null) await p.goto(url + path);
    await p
      .locator(
        ".workspace main h1, .content-page main h1, #main [data-layout-template], #main [data-kfr-root]",
      )
      .first()
      .waitFor();
    await p.evaluate(() => document.fonts.ready);
  };
  const scroll = (n) =>
    n.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const card = (i) => p.locator(".kf-demo").nth(i);
  const finalState = async (i) => {
    const done = await p
      .locator(finals[i])
      .evaluate((n) => getComputedStyle(n).opacity === "1" && n.getClientRects().length > 0);
    guard(done, "missing final state", i);
  };
  try {
    await go("/");
    await p.locator(".kf-replay").first().waitFor();
    const count = await p.locator(".kf-demo").count();
    guard(count === 3, "card count", count);
    const replayed = [];
    for (let i = 0; i < 3; i++) {
      const panel = card(i);
      await scroll(panel);
      const replay = panel.getByRole("button", { name: /Replay animation/i });
      await p.waitForFunction(
        (i) => document.querySelectorAll(".kf-demo")[i].dataset.visible === "true",
        i,
      );
      const old = await panel.locator(".kf-scene").elementHandle();
      await replay.focus();
      if (phone) await replay.tap();
      else await replay.press(i === 1 ? "Space" : "Enter");
      guard(await old.evaluate((n) => !n.isConnected), "button failed to restart", i);
      const active = await panel
        .locator(".kf-scene")
        .evaluate(
          (n) => n.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length,
        );
      guard(active > 0, "replay animation count", i, active);
      replayed.push(active);
      if (!phone) {
        await p.keyboard.press("Tab");
        guard(
          await panel.getByRole("link").evaluate((n) => document.activeElement === n),
          "tab order",
          i,
        );
      }
    }
    await p
      .locator(phone ? ".kf-demo:last-child" : ".kf-grid")
      .screenshot({ path: __dirname + "/results/home-active-" + width + ".png" });
    await p.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await p.waitForFunction(() =>
      Array.from(document.querySelectorAll(".kf-demo")).every((n) => n.dataset.visible === "false"),
    );
    guard(
      await p
        .locator(".kf-scene")
        .evaluateAll((ns) =>
          ns.every((n) =>
            n.getAnimations({ subtree: true }).every((a) => a.playState !== "running"),
          ),
        ),
      "offscreen playback",
    );
    if (!phone) {
      await scroll(card(1));
      await p.waitForFunction(
        (selectors) =>
          selectors.every((sel) => getComputedStyle(document.querySelector(sel)).opacity === "1"),
        finals,
      );
      for (let i = 0; i < 3; i++) await finalState(i);
    }
    await p.emulateMedia({ reducedMotion: "reduce" });
    await p.reload();
    await go(null);
    await p.locator(".kf-demo").first().waitFor();
    await scroll(card(1));
    guard(
      (await p.locator(".kf-replay:visible").count()) === 0,
      "replay visible in reduced motion",
    );
    guard(
      await p
        .locator(".kf-scene")
        .evaluateAll((ns) => ns.every((n) => n.getAnimations({ subtree: true }).length === 0)),
      "motion in reduced mode",
    );
    for (let i = 0; i < 3; i++) await finalState(i);
    const dims = await p.locator(".kf-demo").evaluateAll((ns) =>
      ns.map((n) => {
        const b = n.getBoundingClientRect(),
          m = new DOMMatrix(getComputedStyle(n).transform);
        return {
          width: b.width,
          y: b.y,
          height: b.height,
          angle: m.b,
          overflow: n.scrollWidth - n.clientWidth,
          sceneOverflow:
            n.querySelector(".kf-terminal")?.scrollWidth -
              n.querySelector(".kf-terminal")?.clientWidth || 0,
        };
      }),
    );
    guard(
      dims.every((d) => d.angle === 0 && d.overflow <= 1 && d.sceneOverflow <= 1),
      "tilt/overflow",
      JSON.stringify(dims),
    );
    guard(
      phone
        ? dims[1].y > dims[0].y + dims[0].height
        : dims.every(
            (d) => Math.abs(d.height - dims[0].height) < 1 && Math.abs(d.y - dims[0].y) < 1,
          ),
      "alignment",
    );
    await p
      .locator("#features")
      .evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
    await p
      .locator("#features")
      .screenshot({ path: __dirname + "/results/home-static-" + width + ".png" });
    const faqs = p.locator(".kfr-Fomnl:visible");
    guard((await faqs.count()) === 5, "visible faq count", await faqs.count());
    for (let i = 0; i < 5; i++) {
      const faq = faqs.nth(i);
      await scroll(faq);
      await faq.focus();
      await faq.press(i % 2 ? "Space" : "Enter");
      const answer = faq.locator(".source-faq-answer");
      guard(
        (await answer.isVisible()) && (await faq.getAttribute("aria-expanded")) === "true",
        "FAQ keyboard open",
        i,
      );
      guard(
        await answer.evaluate(
          (n) => n.scrollWidth <= n.clientWidth + 1 && n.scrollHeight <= n.clientHeight + 1,
        ),
        "FAQ clipping",
        i,
      );
      if (i === 3)
        guard(
          /USDG.*ETH.*Robinhood Chain.*Relay/.test(await answer.innerText()),
          "wrong funding copy",
        );
      if (phone) await faq.tap();
      else await faq.click();
      guard(
        !(await answer.isVisible()) && (await faq.getAttribute("aria-expanded")) === "false",
        "FAQ collapse",
        i,
      );
    }
    for (let i = 0; i < 3; i++) {
      const link = card(i).getByRole("link");
      guard((await link.getAttribute("href")) === dest[i], "bad URL", i);
      await scroll(link);
      if (phone) await link.tap();
      else await link.press("Enter");
      await p.waitForURL(url + dest[i]);
      await p
        .locator(i === 2 ? "#api" : i === 1 ? ".bulk-panel" : ".workspace-card-grid")
        .first()
        .waitFor();
      await p.goBack();
      await p.locator(".kf-grid").waitFor();
    }
    console.log(
      width,
      "replay",
      replayed.join("/"),
      "reduced motion, 5 FAQs and 3 destinations checked",
    );
    const anchors = {},
      links = new Set();
    for (const route of routes) {
      await go(route);
      const audit = await p.evaluate(async () => {
        const current = location.pathname;
        const text = (
          document.body.innerText +
          " " +
          document.title +
          " " +
          [...document.querySelectorAll(".source-faq-answer,[aria-label],img")]
            .map((n) => n.getAttribute("aria-label") || n.alt || n.textContent)
            .join(" ")
        ).replace(/\s+/g, " ");
        const flags = text.match(
          /.{0,20}(?:—|\bSolana\b|\bSOL\b|\bBTC\b|\bLightning\b|in the paid asset|order\.delivered|\/v1\/treasury).{0,40}/gi,
        );
        const imgs = [...document.images].filter(
          (n) => n.getClientRects().length > 0 && n.currentSrc?.startsWith(location.origin),
        );
        await Promise.all(
          imgs.map(async (n) => {
            if (n.loading === "lazy") n.loading = "eager";
            try {
              await n.decode();
            } catch {}
          }),
        );
        const broken = imgs.filter((n) => !n.naturalWidth).map((n) => n.getAttribute("src"));
        const over = [
          ...document.querySelectorAll(
            "h1,h2,h3,p,button,a,li,.kf-json>div,.kf-terminal,.source-faq-answer",
          ),
        ].flatMap((n) => {
          const box = n.getBoundingClientRect();
          if (
            !box.width ||
            !box.height ||
            n.closest(
              ".workspace-sidebar:not(.open),.table-scroll,.contract-table,.km-tabs,.km-track,.docs-nav, [hidden]",
            )
          )
            return [];
          if (getComputedStyle(n).visibility === "hidden" || getComputedStyle(n).display === "none")
            return [];
          const outside = box.x < -1 || box.right > innerWidth + 1;
          let clip = false;
          for (let a = n.parentElement; a && a !== document.body; a = a.parentElement) {
            const css = getComputedStyle(a);
            if (["scroll", "auto"].includes(css.overflowX)) return [];
            if (css.display === "contents" || !["hidden", "clip"].includes(css.overflowX)) continue;
            const rect = a.getBoundingClientRect();
            if (box.x < rect.left - 2 || box.right > rect.right + 2) {
              clip = true;
              break;
            }
          }
          if (
            !clip &&
            !outside &&
            !(
              n.clientWidth > 0 &&
              n.scrollWidth > n.clientWidth + 2 &&
              getComputedStyle(n).overflowX === "hidden"
            )
          )
            return [];
          return [
            (n.textContent.trim() || n.getAttribute("aria-label") || n.className)
              .toString()
              .slice(0, 35) +
              " " +
              Math.round(box.x) +
              ".." +
              Math.round(box.right),
          ];
        });
        return {
          current,
          flags,
          broken,
          over,
          ids: [...document.querySelectorAll("[id]")].map((n) => n.id),
          links: [
            ...new Set(
              [...document.querySelectorAll('a[href^="/"]')].map((n) => n.getAttribute("href")),
            ),
          ],
          overflow:
            Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth,
        };
      });
      guard(audit.current === route, "failed navigation", route);
      guard(!audit.flags, "stale text", JSON.stringify(audit.flags));
      guard(!audit.broken.length, "broken image", audit.broken);
      guard(audit.overflow <= 1, "document overflow", audit.overflow);
      if (audit.over.length) issue("potential clipping", audit.over.slice(0, 4).join(" / "));
      anchors[route] = audit.ids;
      audit.links.forEach((h) => links.add(h));
    }
    for (const href of links) {
      const parsed = new URL(href, url),
        base = parsed.pathname,
        hash = parsed.hash.slice(1);
      if (!anchors[base]) issue("unscanned route", base);
      else if (hash && !anchors[base].includes(hash)) issue("missing anchor", href);
    }
    results.push({ width, routes: routes.length, linkTargets: links.size, replayed });
    console.log(width, routes.length, "routes scanned");
  } catch (e) {
    issue(
      "test halted",
      String(e.message).slice(0, 340),
      e.stack?.match(/home-check.cjs:\d+/)?.[0] || "",
    );
  } finally {
    await p.close();
  }
}
(async () => {
  const b = await launch();
  const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1440, 900, 390, 320];
  try {
    await Promise.all(sizes.map((w) => suite(b, w)));
  } finally {
    await b.close();
  }
  fs.writeFileSync(
    __dirname + "/results/home-check.json",
    JSON.stringify({ results, issues }, null, 2),
  );
  console.log("Diagnostics", issues.length, issues.slice(0, 14));
  if (issues.length) process.exitCode = 1;
})();

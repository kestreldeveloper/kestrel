const { launch, url } = require("./screens.cjs");
const assert = require("node:assert/strict");
const routes = [
  "/blog/provider-and-issuer",
  "/blog/first-payout",
  "/blog/bulk-payouts",
  "/blog/team-approvals",
  "/blog/card-rules",
  "/blog/payout-ledger",
  "/case-study",
  "/privacy",
  "/terms",
  "/pricing",
];
(async () => {
  const b = await launch();
  const issues = [];
  try {
    await Promise.all(
      [1440, 900, 390, 320].map(async (width) => {
        const p = await b.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
        p.setDefaultTimeout(7500);
        p.on("pageerror", (err) => issues.push(width + " JS " + err.message));
        for (const route of routes) {
          const r = await p.goto(url + route);
          assert.equal(r.status(), 200);
          await p.locator(route === "/pricing" ? "#plans" : "main .editorial").waitFor();
          await p.evaluate(() => document.fonts.ready);
          const result = await p.evaluate(() => {
            const el = document.querySelector("main") || document.body;
            const off = [...el.querySelectorAll("h1,h2,h3,a,p,button,input,li,strong")]
              .filter((n) => {
                if (!n.offsetWidth) return false;
                const box = n.getBoundingClientRect();
                return (
                  (box.left < -1 || box.right > window.innerWidth + 1) && !n.closest(".kfr-xabqt")
                );
              })
              .map((n) => n.textContent.trim().slice(0, 48));
            return { text: el.innerText, off, over: document.body.scrollWidth - innerWidth };
          });
          if (
            result.off.length ||
            result.over > 1 ||
            /—|refund in the paid asset|refunded in the paid asset|Solana|BTC/i.test(result.text)
          )
            issues.push([width, route, result.off, result.over]);
          if (route === "/pricing") {
            const table = await p.locator("#table").innerText();
            const count = await p
              .locator('#table .kfr-IYx15[data-kfr-name="Text"]:visible')
              .count();
            if (count !== 63 || !table.includes("USDG, ETH") || !table.includes("Phase 3"))
              issues.push([width, route, "cell count", count]);
            assert(!result.text.includes("3% to 6%"), "the removed 3% to 6% claim is back");
          }
          if (route === "/case-study") {
            const calc = p.locator(".case-calculator");
            await calc.getByLabel("Recipients").fill("8");
            assert((await calc.innerText()).includes("$2,000.00"));
            await calc.getByLabel("Recipients").fill("101");
            assert(await calc.getByRole("button").isDisabled());
          }
          if ((width === 390 || width === 1440) && route === "/blog/first-payout")
            await p
              .locator("main")
              .screenshot({ path: __dirname + "/results/copy-qa-first-" + width + ".png" });
        }
        await p.close();
        console.log(width, routes.length, "routes checked");
      }),
    );
  } finally {
    await b.close();
  }
  console.log("Issues", JSON.stringify(issues));
  if (issues.length) process.exitCode = 1;
})();

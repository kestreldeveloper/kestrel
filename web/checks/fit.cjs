const { launch, url: dev } = require("./screens.cjs");
const path = require("node:path");
const assert = require("node:assert/strict");
const url = process.env.SITE_URL || dev;
(async () => {
  const b = await launch(),
    issues = [];
  let count = 0;
  try {
    await Promise.all(
      [320, 390, 657, 932, 1081, 1440].map(async (width) => {
        const p = await b.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
        await p.goto(url + "/dashboard/approvals");
        await p.waitForSelector(".approval-queue");
        await p.evaluate(() => document.fonts.ready);
        if (width <= 1080) await p.getByLabel("Open workspace navigation").click();
        for (const compact of width > 1080 ? [false, true] : [false]) {
          if (compact) await p.getByLabel("Collapse sidebar").click();
          for (const height of [
            1080, 960, 885, 884, 844, 800, 781, 780, 768, 745, 720, 699, 698, 667, 640, 611, 610,
            580, 568, 510, 491, 490, 465, 421, 416, 415, 390, 375, 356, 355, 340, 320, 300, 280,
          ]) {
            await p.setViewportSize({ width, height });
            const result = await p.evaluate(async () => {
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
              const el = document.querySelector(".workspace-sidebar"),
                box = el.getBoundingClientRect();
              const links = [...el.querySelectorAll("a,button")].filter(
                (node) => node.getClientRects().length,
              );
              const outside = links.filter((n) => {
                let r = n.getBoundingClientRect();
                return (
                  r.left < box.left ||
                  r.right > box.right ||
                  r.bottom > box.bottom ||
                  r.top < box.top ||
                  r.bottom > innerHeight ||
                  r.top < 0
                );
              });
              const wide = links.filter(
                (n) => n.scrollWidth > n.clientWidth + 1 && !n.classList.contains("workspace-org"),
              );
              const indicator = el.querySelector(".ws-track").getBoundingClientRect(),
                active = el.querySelector("nav [data-current]").getBoundingClientRect();
              const delta =
                Math.abs(indicator.x - active.x) +
                Math.abs(indicator.y - active.y) +
                Math.abs(indicator.width - active.width);
              return {
                outside: outside.map((n) => n.getAttribute("aria-label") || n.innerText),
                wide: wide.map((n) => n.title),
                scroll: el.scrollHeight - el.clientHeight,
                overflow: getComputedStyle(el).overflowY,
                delta,
                last: Math.round(box.bottom - links.at(-1).getBoundingClientRect().bottom),
                count: el.querySelectorAll("nav a").length,
              };
            });
            if (
              result.outside.length ||
              result.wide.length ||
              result.scroll > 2 ||
              result.delta > 3 ||
              result.overflow !== "clip" ||
              result.count !== 10
            )
              issues.push({ width, height, compact, ...result });
            if (
              !compact &&
              [
                [320, 568],
                [657, 320],
                [932, 414],
                [1440, 720],
                [390, 844],
              ].some(([w, h]) => w == width && h == height)
            )
              await p.screenshot({
                path: path.join(__dirname, "results", "fit-" + width + ".png"),
              });
            count++;
          }
        }
        await p.close();
      }),
    );
  } finally {
    await b.close();
  }
  require("node:fs").writeFileSync(
    path.join(__dirname, "results", "rail-check.json"),
    JSON.stringify(issues, null, 2),
  );
  console.log(count, "layouts,", issues.length, "issues", JSON.stringify(issues.slice(0, 2)));
  assert.equal(issues.length, 0);
})();

// Checks of the live site (the default build, no sample data): every public route at four widths, the security
// headers, robots, and the signed-in workspace, checkout and order pages against an invented API answered in the
// browser (page.route). Nothing here reaches a real API. Screenshots go to checks/results/.
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { launch, url } = require("./screens.cjs");

const API = (process.env.API_URL || "https://api.get-kestrel.com").replace(/\/$/, "");
// WIDTHS=390,768 runs a subset, so the widths can run side by side
const WIDTHS = (process.env.WIDTHS || "390,768,1280,1920").split(",").map(Number);
const ORG = "org_" + "a".repeat(32);
const ORDER = "ord_" + "b".repeat(32);
const APPROVAL = "apr_" + "d".repeat(32);
const BUYER = "0x" + "a1".repeat(20);
const TOKEN = "kss_" + "x".repeat(43);
const now = new Date().toISOString();
const later = new Date(Date.now() + 3600_000).toISOString();
const results = path.join(__dirname, "results");

const routes = [
  "/",
  "/pricing",
  "/blog",
  "/waitlist",
  "/docs",
  "/developers",
  "/case-study",
  "/privacy",
  "/terms",
  "/blog/first-payout",
  "/dashboard",
  "/checkout",
  "/order",
  "/order/" + ORDER,
  "/card",
  "/status",
  "/contracts",
];

// Claims removed because they are false on the live site. They must not come back.
const FALSE = [
  /3% to 6%/,
  /\$7\.50 Kestrel fee/,
  /monthly platform fee/i,
  /API plans include monthly/,
  /Is this a live card-issuing service/,
  /This preview accepts no funds/,
  /Sign once on Robinhood Chain/,
  /emails (?:card )?credentials (?:directly )?to the recipient/,
  /Card credentials go directly from the provider/,
  /Apple Pay and Google Pay depend/,
  /Idempotency-Key/,
  /resend (?:an email|delivery)/,
  /\/v1\/cards\/\{id\}\/(?:resend|cancel)/,
  /Sample data in this browser only/,
  /unfunded/i,
  /provider emails (?:the )?(?:card|recipient)/i,
  /must never pass through Kestrel/,
  /do not add up/i,
  /No account authentication, wallet signature/,
  /fictional names/i,
  /simulate delivery/i,
  /planned (?:checkout|quote|API|product)/i,
  /\/v1\/cards\b/,
  /non-reloadable/i,
  /ID \+ email|order ID and recipient email/i,
];

const order = (status, extra = {}) => ({
  orderId: ORDER,
  status: "built",
  lockedUntil: later,
  fees: {
    cardMicros: "50000000",
    providerFeeMicros: "10000000",
    relayFeeMicros: "40000",
    kestrelFeeMicros: "0",
    totalMicros: "10040000",
  },
  buyer: "0x" + "1".repeat(40),
  relayRequestId: "0x" + "2".repeat(64),
  batchHash: "0x" + "3".repeat(64),
  calls: [],
  leg: "card",
  topupRequired: true,
  topupEstimate: { providerMicros: "51600000", kestrelFeeMicros: "750000" },
  progress: {
    status,
    leg: "card",
    supportId: null,
    topup: { due: status === "issued", available: true, credited: 0, latest: null },
  },
  ...extra,
});

function api(route) {
  const u = new URL(route.request().url());
  const p = u.pathname;
  const json = (body, status = 200) =>
    route.fulfill({
      status,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify(body),
    });
  if (route.request().method() === "OPTIONS")
    return route.fulfill({
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type, authorization, idempotency-key",
        "access-control-allow-methods": "GET, POST",
      },
    });
  if (p === "/v1/auth/session")
    return json({
      signedIn: true,
      principal: { kind: "passkey", id: "cred_1" },
      memberships: [{ orgId: ORG, memberId: "mem_1", role: "owner" }],
    });
  if (p === `/v1/orgs/${ORG}`)
    return json({
      orgId: ORG,
      name: "Example Org",
      accountAddress: null,
      accountKind: null,
      createdAt: now,
      you: { memberId: "mem_1", role: "owner" },
    });
  // totals below: the first payment of a two-step card, 10 USD to issue it plus the 0.04 bridge fee (izipay.test.ts)
  if (p === `/v1/orgs/${ORG}/approvals`)
    return json({
      approvals: [
        {
          approvalRequestId: APPROVAL,
          kind: "order",
          status: "pending",
          approvals: 1,
          threshold: 2,
          totalMicros: "10040000",
        },
      ],
    });
  if (p === `/v1/orgs/${ORG}/approvals/${APPROVAL}`)
    return json({
      approvalRequestId: APPROVAL,
      kind: "order",
      status: "pending",
      threshold: 2,
      approvals: [{ memberId: "mem_2", kind: "passkey", at: now }],
      totalMicros: "10040000",
      summary: { buyer: BUYER, productId: "visa_online", memo: "Approval sample" },
      orderId: null,
      expiresAt: later,
    });
  if (p === `/v1/orgs/${ORG}/orders`)
    return json({
      orders: [
        {
          orderId: ORDER,
          status: "fulfilled",
          productId: "visa_online",
          amountMicros: "50000000",
          totalMicros: "10040000",
          payWith: "USDG",
          memberId: "mem_1",
          memo: "Design fee",
          costCenter: "MKT",
          approvalRequestId: null,
          createdAt: now,
        },
        {
          orderId: "ord_" + "c".repeat(32),
          status: "issued",
          productId: "mastercard_online",
          amountMicros: "25000000",
          totalMicros: "10040000",
          payWith: "ETH",
          memberId: "mem_1",
          memo: null,
          costCenter: null,
          approvalRequestId: null,
          createdAt: now,
        },
      ],
    });
  if (p === `/v1/orgs/${ORG}/policy`)
    return json({
      maxPerCardUsd: "500",
      budgetPeriod: "month",
      budgetUsd: "5000",
      approvalThreshold: 1,
      approvalAboveUsd: "250",
      allowedProducts: null,
      allowedRegions: null,
      memoRequired: false,
      costCenterRequired: false,
      version: 2,
      updatedAt: now,
    });
  if (p === `/v1/orgs/${ORG}/batches`) return json({ batches: [] });
  if (p === `/v1/orgs/${ORG}/members`)
    return json({
      members: [
        {
          memberId: "mem_1",
          role: "owner",
          label: "Finance lead",
          status: "active",
          credentials: [{ kind: "passkey", id: "cred_1" }],
          addedAt: now,
        },
        {
          memberId: "mem_2",
          role: "approver",
          label: "Approver",
          status: "invited",
          credentials: [],
          addedAt: now,
        },
      ],
    });
  if (p === `/v1/orgs/${ORG}/audit`)
    return json({
      events: [
        {
          id: 1,
          action: "policy.set",
          actorMemberId: "mem_1",
          actor: null,
          targetMemberId: null,
          proof: "passkey:cred_1",
          detail: {},
          at: now,
        },
      ],
    });
  if (p === `/v1/orgs/${ORG}/api-keys`) return json({ keys: [] });
  if (p === `/v1/orgs/${ORG}/webhooks`) return json({ webhooks: [] });
  if (p === "/v1/catalog")
    return json({
      products: [
        ["mastercard_online", "mastercard"],
        ["visa_online", "visa"],
        ["mastercard_5556", "mastercard"],
        ["mastercard_537882", "mastercard"],
        ["mastercard_532604", "mastercard"],
      ].map(([id, network]) => ({
        id,
        network,
        region: "GLOBAL",
        minUsdMicros: "5000000",
        maxUsdMicros: "1000000000",
        feeBps: 250,
        feeFlatMicros: "10100000",
        applePay: false,
        expiryMonths: 24,
      })),
      kestrelFeeBps: 150,
      payWith: ["USDG", "ETH"],
      topupSources: [],
    });
  if (p === `/v1/checkout/${ORDER}`) return json(order("issued"));
  if (p === "/v1/card-link/code") return json({ sent: true }, 202);
  if (p === "/v1/card-link/open")
    return json({
      session: "s".repeat(43),
      expiresInSec: 900,
      card: { productId: "visa_online", last4: "4242", amountMicros: "50000000" },
    });
  if (p === "/v1/card-link/details")
    return json({ number: "4000000000004242", expMonth: "12", expYear: "2030", cvv: "123" });
  if (p === "/v1/health") return json({ ok: true, chainId: 4663, version: "test" });
  return json({ error: { code: "NOT_FOUND", message: "Not found." } }, 404);
}

(async () => {
  const browser = await launch();
  const issues = [];
  try {
    // headers and robots: noindex until launch
    const res = await fetch(url + "/");
    assert.equal(res.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.match(
      res.headers.get("content-security-policy") || "",
      /connect-src 'self' https:\/\/api\.get-kestrel\.com/,
    );
    assert.match(await (await fetch(url + "/robots.txt")).text(), /Disallow: \//);

    const gone = await fetch(url + "/no-such-page");
    assert.equal(gone.status, 404);
    assert.match(await gone.text(), /<html/i);

    for (const width of WIDTHS) {
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        reducedMotion: "reduce",
      });
      await context.route(API + "/**", api);
      const p = await context.newPage();
      p.setDefaultTimeout(10000);
      p.on("pageerror", (e) => issues.push(`${width} ${p.url()} JS ${e.message}`));
      for (const route of routes) {
        const r = await p.goto(url + route);
        if (r.status() !== 200) issues.push(`${width} ${route} status ${r.status()}`);
        await p
          .locator("main h1, #main [data-layout-template], .ws-auth-card h1")
          .first()
          .waitFor();
        await p.waitForTimeout(400);
        const audit = await p.evaluate(() => ({
          text: document.body.innerText,
          over:
            Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - innerWidth,
        }));
        if (audit.over > 1) issues.push(`${width} ${route} overflows by ${audit.over}px`);
        for (const re of FALSE) {
          // the API reads this header (app/src/lib/idempotency.ts), and the developer page documents where
          if (route === "/developers" && re.source === "Idempotency-Key") continue;
          if (re.test(audit.text)) issues.push(`${width} ${route} false claim ${re}`);
        }
        const shot = {
          "/": "home",
          "/developers": "developers",
          "/dashboard": "dashboard-signin",
          "/checkout": "checkout",
          ["/order/" + ORDER]: "order",
        }[route];
        if (shot) {
          const name = shot;
          await p.screenshot({
            path: path.join(results, `${name}-${width}.png`),
            fullPage: route !== "/",
          });
        }
      }
      // order page: an issued card offers the load payment, with no unfunded or deadline copy
      await p.goto(url + "/order/" + ORDER);
      await p.getByRole("heading", { name: "Load the card" }).waitFor();
      // the recipient's private card page: address, code, card; the link's secret never reaches a request URL
      const secret = "t".repeat(43);
      const urls = [];
      p.on("request", (r) => urls.push(r.url()));
      await p.goto("about:blank");
      await p.goto(`${url}/card#${ORDER}.${secret}`);
      await p.locator("#main").getByLabel("Email").fill("recipient@example.com");
      await p.getByRole("button", { name: "Email me a code" }).click();
      await p.locator("#main").getByLabel("Code").fill("123456");
      await p.getByRole("button", { name: "Open my card" }).click();
      await p.getByText("4000 0000 0000 4242").waitFor();
      const cardOver = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (cardOver > 1) issues.push(`${width} /card overflows by ${cardOver}px`);
      if (urls.some((u) => u.split("#")[0].includes(secret)))
        issues.push(`${width} /card leaks its link`);
      const kept = await p.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
      if (/4242|123456/.test(kept)) issues.push(`${width} /card keeps card data in the browser`);
      await p.screenshot({ path: path.join(results, `card-${width}.png`), fullPage: true });
      // signed in: the live workspace with the org's own records
      await p.goto(url + "/dashboard");
      await p.evaluate(
        ([t, o]) => {
          sessionStorage.setItem(
            "kestrel.session",
            JSON.stringify({ token: t, expiresAt: new Date(Date.now() + 3600e3).toISOString() }),
          );
          sessionStorage.setItem("kestrel.org", o);
        },
        [TOKEN, ORG],
      );
      await p.goto(url + "/dashboard");
      await p.locator(".ws-overview").waitFor();
      // the page says "Organization" until the name has loaded
      await p.waitForFunction(() => document.body.innerText.includes("Example Org"));
      await p.screenshot({ path: path.join(results, `dashboard-${width}.png`), fullPage: true });
      for (const [slug, marker] of [
        ["cards", "Design fee"],
        ["approvals", "1 of 2 approvals"],
        ["pools", "Not available at launch"],
        ["ledger", "policy.set"],
        ["team", "Finance lead"],
        ["developers", "No API keys yet."],
        ["settings", "Spend policy"],
        ["support", "Find a payout"],
      ]) {
        await p.goto(url + "/dashboard/" + slug);
        await p.getByText(marker, { exact: false }).first().waitFor();
        const over = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        if (over > 1) issues.push(`${width} /dashboard/${slug} overflows by ${over}px`);
        const text = await p.locator("body").innerText();
        if (slug === "approvals" && !text.includes("Paying wallet: " + BUYER))
          issues.push(`${width} /dashboard/approvals does not name the paying wallet`);
        for (const re of FALSE)
          if (re.test(text)) issues.push(`${width} /dashboard/${slug} false claim ${re}`);
      }
      await context.close();
      console.log(width, routes.length, "routes and 9 workspace screens checked");
    }
  } finally {
    await browser.close();
  }
  fs.writeFileSync(path.join(results, "live.json"), JSON.stringify({ issues }, null, 2));
  console.log("Issues", issues.length, JSON.stringify(issues.slice(0, 20), null, 1));
  if (issues.length) process.exitCode = 1;
})();

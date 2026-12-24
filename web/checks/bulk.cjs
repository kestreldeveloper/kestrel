// The bulk screen through the real site: a passkey organization, a CSV of three cards, one payment, three cards issued,
// one loaded from its row, and the load page met by another wallet. The site, the API, the worker and the contracts are
// the real ones on a local copy of mainnet (fork-site.sh). Every figure is compared with the API and with the chain.
//
//   bash web/checks/fork-site.sh --bulk [390|1280]
//
// The passkey is a virtual authenticator of the browser (CDP WebAuthn). A failed check is reported and the run goes on.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const viem = require("viem");
const { privateKeyToAccount } = require("viem/accounts");
const { robinhood } = require("viem/chains");
const { launch, url: SITE } = require("./screens.cjs");

const need = (k) => process.env[k] || assert.fail(`${k} is not set: run web/checks/fork-site.sh`);
const RPC = need("FORK_URL");
const API = need("API_URL");
const STANDINS = need("STANDIN_URL");
for (const u of [RPC, API, STANDINS])
  assert.match(u, /^http:\/\/127\.0\.0\.1:\d+$/, `${u} is not on this machine`);
const stack = JSON.parse(fs.readFileSync(need("SITE_STACK_FILE"), "utf8"));
const results = path.join(__dirname, "results", "bulk");
fs.mkdirSync(results, { recursive: true });

const pub = viem.createPublicClient({
  chain: robinhood,
  transport: viem.http(RPC),
  pollingInterval: 200,
});
const usdgOf = (a) =>
  pub.readContract({
    address: stack.usdg,
    abi: viem.erc20Abi,
    functionName: "balanceOf",
    args: [a],
  });
const ethOf = (address) => pub.getBalance({ address });
const eq = (a, b) => a.toLowerCase() === b.toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = async (u) => (await fetch(u)).json();

// ---------------------------------------------------------------- the wallet

const BATCH_MODE = `0x01${"00".repeat(31)}`;
const batchAbi = viem.parseAbi(["function execute(bytes32 mode, bytes data) payable"]);

/** One browser wallet. `sent` holds every transaction it broadcast, `prompts` everything it was asked to approve. */
function makeWallet(name, batches) {
  const { key } = stack.wallets[name];
  const account = privateKeyToAccount(key);
  const client = viem.createWalletClient({ account, chain: robinhood, transport: viem.http(RPC) });
  const w = { address: account.address, sent: [], prompts: [] };
  const bundles = new Map();
  const rpc = (method, params) => pub.request({ method, params });
  const send = async (tx) => {
    const hash = await client.sendTransaction(tx);
    w.sent.push(hash);
    return hash;
  };
  w.request = async ({ method, params = [] }) => {
    switch (method) {
      case "eth_accounts":
      case "eth_requestAccounts":
        return [account.address];
      case "eth_chainId":
        return "0x1237";
      case "net_version":
        return "4663";
      case "wallet_requestPermissions":
      case "wallet_getPermissions":
        return [{ parentCapability: "eth_accounts" }];
      case "wallet_switchEthereumChain":
        assert.equal(params[0].chainId, "0x1237");
        return null;
      case "eth_signTypedData_v4": {
        const t = JSON.parse(params[1]);
        w.prompts.push({ method, primaryType: t.primaryType, message: t.message });
        const { EIP712Domain: _d, ...types } = t.types;
        return account.signTypedData({ ...t, types });
      }
      case "eth_sendTransaction": {
        const t = params[0];
        assert.ok(eq(t.from, account.address), "transaction from another account");
        w.prompts.push({ method, to: t.to });
        // like a real wallet, refuse what the node says cannot be paid or would revert
        return send({ to: t.to, data: t.data, value: BigInt(t.value ?? 0) });
      }
      case "wallet_getCapabilities":
        if (!batches) throw Object.assign(new Error("Method not supported"), { code: 4200 });
        return { "0x1237": { atomic: { status: "supported" } } };
      case "wallet_sendCalls": {
        if (!batches) throw Object.assign(new Error("Method not supported"), { code: 4200 });
        const { calls } = params[0];
        w.prompts.push({ method, calls: calls.length });
        const data = viem.encodeFunctionData({
          abi: batchAbi,
          functionName: "execute",
          args: [
            BATCH_MODE,
            viem.encodeAbiParameters(viem.parseAbiParameters("(address,uint256,bytes)[]"), [
              calls.map((c) => [c.to, BigInt(c.value ?? 0), c.data ?? "0x"]),
            ]),
          ],
        });
        // the first batch also delegates the account to the batch executor (EIP-7702), as browser wallets do
        const upgraded = await pub.getCode({ address: account.address });
        const authorizationList = upgraded
          ? undefined
          : [await client.signAuthorization({ contractAddress: stack.batcher, executor: "self" })];
        const hash = await send({ to: account.address, data, authorizationList });
        bundles.set(hash, hash);
        return { id: hash };
      }
      case "wallet_getCallsStatus": {
        const hash = bundles.get(params[0]);
        const r = await rpc("eth_getTransactionReceipt", [hash]).catch(() => null);
        return {
          version: "2.0.0",
          id: hash,
          chainId: "0x1237",
          atomic: true,
          status: !r ? 100 : r.status === "0x1" ? 200 : 500,
          receipts: r ? [r] : [],
        };
      }
      default:
        if (/^(eth_(get|call|block|estimate|gas|fee|max)|web3_)/.test(method))
          return rpc(method, params);
        throw Object.assign(new Error(`Method not supported: ${method}`), { code: 4200 });
    }
  };
  return w;
}

/** A page whose console errors, page errors and failed requests are collected in `errors`. */
async function openPage(browser, width, wallet) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
  page.on("pageerror", (e) => errors.push(`page: ${e.message}`));
  page.on("requestfailed", (r) => {
    const why = r.failure()?.errorText;
    if (why !== "net::ERR_ABORTED") errors.push(`request: ${r.url()} ${why}`);
  });
  page.on("response", (r) => r.status() >= 400 && errors.push(`${r.status()} ${r.url()}`));
  if (wallet) {
    await page.exposeFunction("__wallet", async (req) => {
      try {
        return { result: await wallet.request(req) };
      } catch (e) {
        if (/^(wallet_sendCalls|eth_send)/.test(req.method))
          console.log(
            `  wallet ${req.method} failed: ${String(e.details ?? e.message).slice(0, 400)}`,
          );
        return { error: { code: e.code ?? -32603, message: e.shortMessage ?? e.message } };
      }
    });
    await page.addInitScript(() => {
      window.ethereum = {
        on() {},
        removeListener() {},
        async request(req) {
          const r = await window.__wallet(JSON.parse(JSON.stringify(req)));
          if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code });
          return r.result;
        },
      };
    });
  }
  return { context, page, errors };
}

const rowsOf = (scope, selector) =>
  scope
    .locator(`${selector} tbody tr`)
    .evaluateAll((trs) =>
      trs.map((tr) => [
        tr.querySelector("th").textContent.trim(),
        tr.querySelector("td").textContent.trim(),
      ]),
    );

/** "$1,010.04", "10.04 USDG" or "0.00665 ETH" to base units. */
function units(text, decimals = 6) {
  const m = /^\$?([\d,]+(?:\.\d+)?)(?: (?:USDG|ETH))?$/.exec(text);
  assert.ok(m, `not an amount: "${text}"`);
  return viem.parseUnits(m[1].replaceAll(",", ""), decimals);
}

/** The fee table shows the API's figures, and the lines above the total add up to it. */
async function checkFees(scope, answer, where) {
  const rows = await rowsOf(scope, "table.fees");
  const by = Object.fromEntries(rows.map(([k, v]) => [k, units(v)]));
  const first = answer.leg !== "topup" && answer.topupRequired;
  const f = answer.fees;
  const expected = {
    ...(first
      ? { "Card amount, paid in the second payment": BigInt(f.cardMicros) }
      : { "Card amount": BigInt(f.cardMicros) }),
    "Provider fee": BigInt(f.providerFeeMicros),
    "Bridge fee (Relay)": BigInt(f.relayFeeMicros),
    "Kestrel fee": BigInt(f.kestrelFeeMicros),
    [first ? "Total of this payment" : "Total"]: BigInt(f.totalMicros),
  };
  assert.deepEqual(by, expected, `${where}: the fee table differs from the API`);
  const at = rows.findIndex(([k]) => k.startsWith("Total"));
  const sum = rows.slice(0, at).reduce((s, [, v]) => s + units(v), 0n);
  assert.equal(sum, units(rows[at][1]), `${where}: the lines do not add up to the total`);
}

/** "You pay" and the decoded payment show the amount the API asks for. */
async function checkPay(scope, answer, where) {
  const eth = answer.pay.asset === "ETH";
  // the page cuts ETH at 6 decimals
  const cut = (v) => (eth ? v - (v % 10n ** 12n) : v);
  const amount = (t) => units(t.replace(/ \(about .*$/, ""), eth ? 18 : 6);
  const pays = await scope.locator(".pay-line strong").innerText();
  assert.equal(
    amount(pays),
    cut(BigInt(answer.pay.amount)),
    `${where}: "You pay" differs from the API`,
  );
  const lines = await rowsOf(scope, "table.decoded");
  const out = lines.find(([k]) => k === "Leaves your wallet");
  assert.equal(amount(out[1]), cut(BigInt(answer.pay.amount)), `${where}: decoded total differs`);
  if (!eth)
    assert.equal(
      answer.pay.amount,
      answer.fees.totalMicros,
      `${where}: pay differs from the total`,
    );
  else {
    // the USD total is the ETH amount at the locked price, within a cent
    const usd = (BigInt(answer.pay.amount) * BigInt(answer.ethUsdPrice8)) / 10n ** 20n;
    const off = usd - BigInt(answer.fees.totalMicros);
    assert.ok(
      off < 10_000n && off > -10_000n,
      `${where}: ETH amount is worth ${usd}, total ${answer.fees.totalMicros}`,
    );
  }
}

const balances = async (w) => ({
  usdg: await usdgOf(w.address),
  eth: await ethOf(w.address),
  safeUsdg: await usdgOf(stack.feeSafe),
  safeEth: await ethOf(stack.feeSafe),
  sent: w.sent.length,
});

const answerTo = (page, method, re) =>
  page.waitForResponse(
    (r) => r.request().method() === method && re.test(new URL(r.url()).pathname),
    { timeout: 30_000 },
  );

const shot = (page, name) =>
  page.screenshot({ path: path.join(results, `${name}.png`), fullPage: true });

// ---------------------------------------------------------------- checks

let passed = 0;
const failures = [];
const notes = [];
async function check(name, f) {
  try {
    await f();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures.push(`${name}: ${e.message}`);
    console.log(`  FAIL ${name}: ${e.message.slice(0, 900)}`);
  }
}
const note = (t) => {
  notes.push(t);
  console.log(`  note ${t}`);
};

const WRONG = /undefined|NaN|\[object|do not add up|will not ask for a signature|went wrong/i;
/** No sideways scroll, no broken text, no console error. */
async function sound(page, errors, where) {
  await check(`${where}: no sideways scroll, broken text or browser error`, async () => {
    const seen = await page.evaluate(() => ({
      text: document.body.innerText,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      wide: [...document.querySelectorAll("body *")]
        .filter((e) => {
          const r = e.getBoundingClientRect();
          if (!r.width || r.right <= document.documentElement.clientWidth + 1) return false;
          for (let p = e.parentElement; p; p = p.parentElement)
            if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) return false;
          return getComputedStyle(e).position !== "fixed";
        })
        .slice(0, 5)
        .map((e) => `${e.tagName}.${e.className}`),
    }));
    assert.ok(seen.overflow <= 0, `the page is ${seen.overflow}px too wide: ${seen.wide}`);
    assert.doesNotMatch(seen.text, WRONG);
    const got = errors.splice(0);
    assert.deepEqual(got, []);
  });
}

const token = (page) =>
  page.evaluate(() => {
    for (const k of Object.keys(sessionStorage)) {
      const m = /kss_[A-Za-z0-9_-]+/.exec(sessionStorage.getItem(k));
      if (m) return m[0];
    }
    return null;
  });
const orgCall = async (page, orgId, p) => {
  const r = await fetch(`${API}/v1/orgs/${orgId}${p}`, {
    headers: { authorization: `Bearer ${await token(page)}` },
  });
  assert.ok(r.ok, `${p}: HTTP ${r.status}`);
  return p.endsWith(".csv") ? r.text() : r.json();
};
const facts = (scope) =>
  scope
    .locator("dl.facts > div")
    .evaluateAll((ds) =>
      Object.fromEntries(
        ds.map((d) => [
          d.querySelector("dt").textContent.trim(),
          d.querySelector("dd").textContent.trim(),
        ]),
      ),
    );
const cells = (page) =>
  page
    .locator("table.bulk-rows tbody tr")
    .evaluateAll((trs) => trs.map((tr) => [...tr.children].map((td) => td.textContent.trim())));
async function until(what, read, ok, ms = 150_000) {
  const end = Date.now() + ms;
  let got;
  while (Date.now() < end) {
    got = await read().catch((e) => e.message);
    if (ok(got)) return got;
    await sleep(500);
  }
  assert.fail(`${what}: still ${JSON.stringify(got)} after ${ms / 1000}s`);
}
const connect = async (page) => {
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await page.getByRole("menuitem", { name: "Browser wallet" }).click();
};
async function goBulk(page, width) {
  if (width < 1081) await page.getByRole("button", { name: "Open workspace navigation" }).click();
  await page.locator("#workspace-sidebar").getByRole("link", { name: "Bulk payouts" }).click();
  await page.locator(".bulk input[type=file]").waitFor({ state: "attached" });
}
const M = 1_000_000n;
const FACES = [25n * M, 40_500_000n, 60n * M];
const FACE_TEXT = ["25.00", "40.50", "60.00"];
const PRODUCTS = ["mastercard_online", "visa_online", "mastercard_online"];

// ---------------------------------------------------------------- the flow

async function bulk(browser, width) {
  const w = `${width}px`;
  console.log(`bulk, ${w}`);
  const wallet = makeWallet(`batchUsdg${width}`, true);
  const { context, page, errors } = await openPage(browser, width, wallet);
  const snap = (n) => shot(page, `${width}-${n}`);
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  try {
    // 1. the organization
    await page.goto(`${SITE}/dashboard`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "New organization" }).click();
    await page.getByLabel("Organization name").fill(`Bulk ${width}`);
    await sound(page, errors, `${w} create organization`);
    await check(`${w} the create-organization card keeps space around its text`, async () => {
      const pad = await page
        .locator(".ws-auth-card")
        .evaluate((e) => parseFloat(getComputedStyle(e).paddingLeft));
      assert.ok(pad >= 16, `${pad}px`);
    });
    await snap("01-create-org");
    const made = answerTo(page, "POST", /^\/v1\/orgs$/);
    await page.getByRole("button", { name: "Create with a passkey" }).click();
    const org = await (await made).json();
    const orgId = org.org?.orgId;
    await check(`${w} an organization is created with a passkey`, async () => {
      assert.ok(orgId, JSON.stringify(org));
      await page.locator(".workspace-page-title h1").waitFor();
      assert.ok(await token(page), "no session in this tab");
    });
    await page.waitForTimeout(800);
    await sound(page, errors, `${w} overview`);

    // 2. the bulk screen
    await goBulk(page, width);
    await check(`${w} the limits stand on the bulk screen before a file is chosen`, async () => {
      const t = await page.locator(".bulk .page-head").innerText();
      for (const x of [
        /200 rows/,
        /256 KB/,
        /10 cards and \$2,000 per paying wallet/,
        /3 cards per recipient email/,
        /5 cards per network/,
        /50 cards a day/,
      ])
        assert.match(t, x);
    });
    await sound(page, errors, `${w} empty bulk screen`);
    await snap("02-bulk-empty");

    // the site's own example
    await page.getByRole("button", { name: "Use the example" }).click();
    let up = answerTo(page, "POST", /\/batches$/);
    await page.getByRole("button", { name: "Check rows" }).click();
    const ex = await (await up).json();
    await page.getByText("rows checked").waitFor();
    await page.waitForTimeout(600);
    await snap("03-example");
    await check(`${w} the site's own example file passes the site's own check`, async () => {
      assert.deepEqual(
        ex.report.filter((r) => !r.ok).map((r) => `row ${r.row}: ${r.reason}`),
        [],
      );
    });
    await sound(page, errors, `${w} example file`);

    // 3. the CSV of three cards
    const mail = (i) => `bulk${i}-${width}@recipient.test`;
    const csv = [
      "product,amount,recipient_email,memo,cost_center",
      ...FACES.map((_f, i) => `${PRODUCTS[i]},${FACE_TEXT[i]},${mail(i + 1)},card ${i + 1},ops`),
    ].join("\r\n");
    await page
      .locator(".bulk input[type=file]")
      .setInputFiles({ name: "cards.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await until(
      "the file in the text box",
      () => page.locator(".bulk textarea").inputValue(),
      (v) => v.includes(mail(3)),
    );
    up = answerTo(page, "POST", /\/batches$/);
    await page.getByRole("button", { name: "Check rows" }).click();
    const uploaded = await (await up).json();
    const id = uploaded.batch?.batchId;
    assert.ok(id, `no batch: ${JSON.stringify(uploaded)}`);
    const review = page.locator("section.review");
    await until(
      "the batch",
      () => facts(review),
      (f) => f.Batch === id,
    );
    await page.locator("table.bulk-rows").waitFor();
    const api = () => orgCall(page, orgId, `/batches/${id}`);
    await check(
      `${w} three rows ready, card count and face value as the API has them`,
      async () => {
        assert.match(
          await page.locator(".bulk form table caption").innerText(),
          /3 rows checked: 3 ready, 0 to fix/,
        );
        const b = (await api()).batch;
        const f = await facts(review);
        assert.equal(b.totalUsd, "125.50");
        assert.equal(f["Face value"], `${b.totalUsd} USD`);
        assert.equal(f.Cards, `${b.rows} (${b.ok} ok, ${b.failed} failed)`);
      },
    );
    await sound(page, errors, `${w} checked file`);
    await snap("04-checked");

    // 4. approval, wallet, the payment
    await page.getByRole("button", { name: "Request approval" }).click();
    await page.getByText("No approval needed").waitFor();
    await connect(page);
    const buildButton = page.getByRole("button", { name: "Build the payment" });
    await buildButton.waitFor();
    await sound(page, errors, `${w} ready to build`);
    await snap("05-approved");
    const built = answerTo(page, "POST", /\/pay$/);
    await buildButton.click();
    const pay = await (await built).json();
    assert.ok(pay.calls, `no payment: ${JSON.stringify(pay)}`);
    const payButton = page.getByRole("button", { name: /^Sign and pay/ });
    await payButton.waitFor();

    await check(
      `${w} limits, both payments and each card's rules stand above the pay button`,
      async () => {
        const at = (await payButton.boundingBox()).y;
        const catalog = (await json(`${API}/v1/catalog`)).products;
        const above = async (loc, what) => {
          assert.equal(await loc.count(), 1, `${what}: shown ${await loc.count()} times`);
          assert.ok(await loc.isVisible(), `${what} is hidden`);
          assert.ok((await loc.boundingBox()).y < at, `${what} is under the pay button`);
        };
        await above(page.getByText("Daily limits also apply"), "the limits");
        await above(
          review.getByText("Each card then needs its own second payment"),
          "the second payment",
        );
        await above(
          review.getByText("The batch payment has the cards issued with a zero balance"),
          "the first payment",
        );
        for (const p of new Set(PRODUCTS)) {
          const rules = catalog.find((c) => c.id === p)?.rules;
          assert.ok(rules, `the API has no rules for ${p}`);
          const n = await review
            .locator("p.small", { hasText: "Provider rules and bank fees" })
            .allInnerTexts();
          assert.ok(
            n.some((t) => t.includes(rules)),
            `the rules of ${p} are not shown: ${n}`,
          );
        }
        assert.equal(await review.locator("h3").count(), 2);
      },
    );
    await check(`${w} the decoded payment is the API's, line by line, and adds up`, async () => {
      const lines = await rowsOf(review, "table.decoded");
      const deposits = pay.rows.reduce((s, r) => s + BigInt(r.amountIn), 0n);
      assert.deepEqual(
        lines.map(([k, v]) => [k, units(v)]),
        [
          ["Approve the Relay depository to take", deposits],
          ...pay.rows.map((r) => [`Deposit to Relay for row ${r.row}`, BigInt(r.amountIn)]),
          ["Kestrel fee for all 3 cards to the fee Safe", BigInt(pay.fee)],
          ["Leaves your wallet", BigInt(pay.total)],
        ],
      );
      assert.equal(deposits + BigInt(pay.fee), BigInt(pay.total));
      assert.equal(BigInt(pay.fee), (125_500_000n * 150n) / 10_000n, "the fee is not 1.5%");
      const b = /pay ([\d.,]+ USDG)/.exec(await payButton.innerText())[1];
      assert.equal(units(b), BigInt(pay.total));
    });
    await check(`${w} the amount of the second payments stands before the pay button`, async () => {
      const t = await review.innerText();
      assert.match(
        t,
        /(second|load)[^.]{0,120}\$?\d+(\.\d+)?/i,
        "no figure for what the loads will cost",
      );
    });
    await sound(page, errors, `${w} payment built`);
    await snap("06-payment");
    note(
      `${w} rows while the batch waits for its payment: page ${(await cells(page)).map((c) => c[3])}, API ${(await api()).rows.map((r) => r.status)}`,
    );

    // 5. pay
    const before = await balances(wallet);
    await payButton.click();
    await page
      .getByText("Payment sent. Each card is checked on chain and then bought.")
      .waitFor({ timeout: 90_000 });
    await check(
      `${w} one transaction took exactly the total, and the fee Safe got the fee`,
      async () => {
        const after = await balances(wallet);
        assert.equal(after.sent - before.sent, 1);
        const r = await pub.waitForTransactionReceipt({ hash: wallet.sent.at(-1) });
        assert.equal(r.status, "success");
        assert.equal(before.usdg - after.usdg, BigInt(pay.total));
        assert.equal(after.safeUsdg - before.safeUsdg, BigInt(pay.fee));
      },
    );
    await check(`${w} no pay button can be pressed once paid, and none is left`, async () => {
      // while the page still works on the payment its button stands there disabled
      const live = page.getByRole("button", { name: /Sign and pay|Continue this payment/ });
      for (let i = 0; i < 20; i++) {
        const on = await live.evaluateAll((l) =>
          l.filter((b) => !b.disabled).map((b) => b.textContent),
        );
        assert.deepEqual(on, []);
        await sleep(200);
      }
      assert.equal(await live.count(), 0);
    });
    await snap("07-paid");
    await sound(page, errors, `${w} just paid`);

    // 6. issued, without touching the page
    await check(`${w} the three rows turn to "Issued, not loaded" on their own`, async () => {
      await until(
        "rows",
        () => cells(page),
        (r) => Array.isArray(r) && r.length === 3 && r.every((c) => c[3] === "Issued, not loaded"),
      );
    });
    await page.waitForTimeout(5_500);
    await check(`${w} every issued row is the API's and offers "Load this card"`, async () => {
      const a = await api();
      const c = await cells(page);
      assert.deepEqual(
        c,
        a.rows.map((r) => [
          String(r.row),
          r.productId,
          `${r.amountUsd} USD`,
          "Issued, not loaded",
          r.last4 ?? "-",
          r.supportId ?? "-",
          "Load this card",
        ]),
      );
      assert.deepEqual(
        a.rows.map((r) => r.amountUsd),
        FACE_TEXT,
      );
      assert.equal((await facts(review)).Status, "Cards issued, not all loaded");
      const s = await json(`${STANDINS}/state`);
      assert.deepEqual(s.problems, []);
    });
    await sound(page, errors, `${w} issued`);
    await snap("08-issued");
    await check(
      `${w} "Load this card" can be seen without scrolling the table sideways`,
      async () => {
        const box = await page
          .locator("table.bulk-rows")
          .getByRole("link", { name: "Load this card" })
          .first()
          .evaluate((a) => {
            const s = a.closest(".table-scroll");
            return {
              link: Math.round(a.getBoundingClientRect().left),
              edge: Math.round(s.getBoundingClientRect().right),
              table: s.scrollWidth,
              room: s.clientWidth,
            };
          });
        assert.ok(
          box.link < box.edge,
          `the link starts at ${box.link}px, the table shows up to ${box.edge}px (${box.table}px wide in ${box.room}px)`,
        );
      },
    );
    note(
      `${w} after paying, the payment table still reads: "${await review
        .locator("table.decoded caption")
        .innerText()
        .catch(() => "gone")}"`,
    );

    // 7. load the first card from its row
    const rows = (await api()).rows;
    const [first, second] = rows;
    await page
      .locator("table.bulk-rows")
      .getByRole("link", { name: "Load this card" })
      .first()
      .click();
    await page.waitForURL((u) => u.pathname === `/order/${first.orderId}`);
    const panel = page.locator(".topup-leg");
    await panel.waitFor();
    await page.waitForTimeout(1_500);
    if (await panel.getByRole("button", { name: "Connect wallet" }).count()) {
      note(`${w} the load page asks to connect the wallet again`);
      await connect(page);
    }
    const loadButton = panel.getByRole("button", { name: "Load the card", exact: true });
    await loadButton.waitFor();
    await sound(page, errors, `${w} load page`);
    await snap("09-load-page");
    note(`${w} load page says: ${(await panel.innerText()).replace(/\s+/g, " ").slice(0, 700)}`);
    await check(`${w} the load page offers this row's amount`, async () => {
      assert.equal(await panel.getByLabel("Amount to load (USD)").inputValue(), FACE_TEXT[0]);
    });
    const built2 = answerTo(page, "POST", /^\/v1\/checkout\/[^/]+\/topup$/);
    await loadButton.click();
    const load = await (await built2).json();
    assert.ok(load.calls, `no load payment: ${JSON.stringify(load)}`);
    await panel.locator("table.decoded").waitFor();
    await page.waitForTimeout(1_000);
    await check(
      `${w} the load payment's fees are the API's, add up, and carry no second Kestrel fee`,
      async () => {
        const by = await rowsOf(panel, "table.fees");
        const f = load.fees;
        assert.equal(f.kestrelFeeMicros, "0");
        assert.equal(BigInt(f.cardMicros), FACES[0]);
        const total = by.findIndex(([k]) => k.startsWith("Total"));
        assert.equal(units(by[total][1]), BigInt(f.totalMicros));
        assert.equal(
          by.slice(0, total).reduce((s, [, v]) => s + units(v), 0n),
          BigInt(f.totalMicros),
          JSON.stringify(by),
        );
        const out = (await rowsOf(panel, "table.decoded")).find(
          ([k]) => k === "Leaves your wallet",
        );
        assert.equal(units(out[1]), BigInt(load.pay.amount));
        assert.equal(
          units(await panel.locator(".pay-line strong").innerText()),
          BigInt(load.pay.amount),
        );
      },
    );
    await sound(page, errors, `${w} load payment built`);
    await snap("10-load-payment");
    const b2 = await balances(wallet);
    await panel.getByRole("button", { name: "Load the card and sign" }).click();
    await page.waitForURL((u) => u.pathname === `/order/${load.orderId}`, { timeout: 60_000 });
    await check(`${w} the load took exactly its total and no fee`, async () => {
      const a2 = await balances(wallet);
      assert.equal(b2.usdg - a2.usdg, BigInt(load.pay.amount));
      assert.equal(a2.safeUsdg, b2.safeUsdg);
    });
    await check(`${w} the load order reaches "fulfilled"`, () =>
      until(
        "load order",
        () => page.locator(".order-facts strong").first().innerText(),
        (s) => s === "fulfilled",
      ),
    );
    await sound(page, errors, `${w} load order`);
    await snap("11-loaded");
    note(
      `${w} links on the load order page: ${JSON.stringify(await page.locator(".page a").evaluateAll((l) => l.map((a) => `${a.textContent.trim()} -> ${a.getAttribute("href").slice(0, 60)}`)))}`,
    );

    // 8. back to the batch
    await page.goBack();
    await page.waitForTimeout(1_000);
    note(`${w} Back 1 leads to ${new URL(page.url()).pathname}`);
    await page.goBack();
    await page.waitForTimeout(2_500);
    note(
      `${w} Back 2 leads to ${new URL(page.url()).pathname}; batch shown: ${JSON.stringify(await facts(review).catch(() => null))}; ${(await review.innerText().catch(() => "")).slice(0, 120)}`,
    );
    await snap("12-back");
    if (!new URL(page.url()).pathname.startsWith("/dashboard/bulk"))
      await page.goto(`${SITE}/dashboard/bulk`, { waitUntil: "networkidle" });
    if ((await facts(review).catch(() => ({}))).Batch !== id) {
      const row = page.locator(".bulk-section tr", { hasText: id.slice(0, 12) });
      note(`${w} the list of batches calls it: ${(await row.innerText()).replace(/\s+/g, " ")}`);
      await row.getByRole("button", { name: "Open" }).click();
      await until(
        "the batch",
        () => facts(review),
        (f) => f.Batch === id,
      );
    }
    await check(
      `${w} back on the batch, the loaded row changed and the others did not`,
      async () => {
        const c = await until(
          "rows",
          () => cells(page),
          (r) => r[0]?.[3] === "Delivered",
          60_000,
        );
        const a = await api();
        const s = await json(`${STANDINS}/state`);
        const at = s.cards.find((x) => x.client_card_ref === first.orderId);
        assert.equal(Number(at.balance), 25);
        assert.equal(c[0][4], at.last4);
        assert.equal(c[0][6], "See the order");
        assert.deepEqual(
          c.slice(1).map((r) => [r[3], r[6]]),
          [
            ["Issued, not loaded", "Load this card"],
            ["Issued, not loaded", "Load this card"],
          ],
        );
        const f = await until(
          "count",
          () => facts(review),
          (x) => /1 ok/.test(x.Cards),
          20_000,
        );
        assert.equal(f.Cards, `3 (${a.batch.ok} ok, ${a.batch.failed} failed)`);
        assert.equal(f.Status, "Cards issued, not all loaded");
      },
    );
    await sound(page, errors, `${w} batch after the load`);
    await snap("13-batch-after");
    await check(`${w} the report file says what the table says`, async () => {
      const dl = page.waitForEvent("download", { timeout: 15_000 });
      await page.getByRole("button", { name: "Download the report (CSV)" }).click();
      const text = fs.readFileSync(await (await dl).path(), "utf8");
      note(`${w} report: ${JSON.stringify(text)}`);
      assert.equal(text, await orgCall(page, orgId, `/batches/${id}/report.csv`));
    });
    await page.goto(`${SITE}/dashboard/cards`, { waitUntil: "networkidle" });
    await page.waitForTimeout(800);
    await sound(page, errors, `${w} cards screen`);
    await snap("14-cards");
    note(
      `${w} cards screen: ${(await page.locator("main").innerText()).replace(/\s+/g, " ").slice(0, 900)}`,
    );
    await check(`${w} "Total paid" of the loaded card is what was paid for it`, async () => {
      const row = page.locator("table.k-table tbody tr", {
        hasText: first.orderId.replace("ord_", "").slice(0, 12),
      });
      const shown = units((await row.locator("td").nth(3).innerText()).trim());
      const p1 = pay.rows.find((r) => r.orderId === first.orderId);
      const paid = BigInt(p1.amountIn) + BigInt(p1.kestrelFeeMicros) + BigInt(load.pay.amount);
      const off = shown - paid;
      assert.ok(
        off < 10_000n && off > -10_000n,
        `the page says ${shown}, the wallet paid ${paid} micros for this card`,
      );
    });
    await page.goto(`${SITE}/dashboard/ledger`, { waitUntil: "networkidle" });
    await page.waitForTimeout(800);
    await snap("15-ledger");
    note(
      `${w} ledger: ${(await page.locator("main").innerText()).replace(/\s+/g, " ").slice(0, 900)}`,
    );
    await sound(page, errors, `${w} ledger screen`);

    // 9. another wallet on the second card's load page
    const other = makeWallet(`permitUsdg${width}`, true);
    const o = await openPage(browser, width, other);
    try {
      await o.page.goto(`${SITE}/order/${second.orderId}`, { waitUntil: "networkidle" });
      await connect(o.page);
      const p2 = o.page.locator(".topup-leg");
      const refused = answerTo(o.page, "POST", /\/topup$/);
      await p2.getByRole("button", { name: "Load the card", exact: true }).click();
      const status = (await refused).status();
      await o.page.waitForTimeout(800);
      await check(
        `${w} another wallet is told that only the paying wallet can load, and is asked for nothing`,
        async () => {
          assert.equal(status, 404);
          assert.match(
            await p2.innerText(),
            /Only the wallet that paid for this card can load it\. For a card from a batch, that is the wallet that paid the batch/,
          );
          assert.deepEqual([other.sent.length, other.prompts.length], [0, 0]);
          assert.equal(await p2.locator("table.decoded").count(), 0);
        },
      );
      const e = o.errors.splice(0).filter((x) => !/404/.test(x));
      await sound(o.page, e, `${w} another wallet`);
      await shot(o.page, `${width}-16-other-wallet`);
    } finally {
      await o.context.close();
    }
  } catch (e) {
    failures.push(`${w} the flow stopped: ${e.message}`);
    console.log(`  STOP ${w}: ${e.message.slice(0, 1500)}`);
    await snap("99-stopped").catch(() => {});
  } finally {
    await context.close();
  }
}

(async () => {
  assert.match(
    await pub.request({ method: "web3_clientVersion" }),
    /anvil/,
    "the chain is not anvil",
  );
  const wanted = process.argv.slice(2).map(Number);
  const browser = await launch();
  for (const width of wanted.length ? wanted : [390, 1280]) await bulk(browser, width);
  await browser.close();
  console.log(
    `bulk: ${passed} checks passed, ${failures.length} failed; screenshots in web/checks/results/bulk`,
  );
  for (const f of failures) console.log(`- ${f}`);
  process.exit(failures.length ? 1 : 0);
})();

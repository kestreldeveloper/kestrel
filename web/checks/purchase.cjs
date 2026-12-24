// A real purchase through the real site: choose a card, quote, pay, load the card, open the recipient's private link.
// The site, the API, the worker and the contracts are the real ones on a local copy of mainnet (fork-site.sh); no API
// answer is mocked. Every figure on the page is compared with the API's answer and with what left the wallet on chain,
// and any warning, error text or console error fails the run.
//
//   bash web/checks/fork-site.sh --test                  # start the stack, run this, stop
//   bash web/checks/fork-site.sh --test batchUsdg390     # some of the cases, by name
//
// The wallet is an EIP-1193 provider in the page whose requests are signed here with a fresh key funded on the copy.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const viem = require("viem");
const { privateKeyToAccount } = require("viem/accounts");
const { robinhood } = require("viem/chains");
const { launch, url: SITE } = require("./screens.cjs");

const need = (k) =>
  process.env[k] || assert.fail(`${k} is not set: run web/checks/fork-site.sh --test`);
const RPC = need("FORK_URL");
const API = need("API_URL");
const STANDINS = need("STANDIN_URL");
for (const u of [RPC, API, STANDINS])
  assert.match(u, /^http:\/\/127\.0\.0\.1:\d+$/, `${u} is not on this machine`);
const stack = JSON.parse(fs.readFileSync(need("SITE_STACK_FILE"), "utf8"));
const results = path.join(__dirname, "results", "purchase");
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

// ---------------------------------------------------------------- the browser

/** Text a buyer must never meet on a correct order. */
const WRONG =
  /do not pay|do not add up|will not ask for a signature|under review|went wrong|holds less|did not record|undefined|NaN|\[object/i;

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

/** No warning, error or suspicious text on the page, no sideways scroll, nothing in the console. */
async function clean(page, errors, where) {
  const seen = await page.evaluate(() => ({
    notices: [
      ...document.querySelectorAll(
        ".notice-warn, .notice-error, .warn-text, .field-error, [role=alert]",
      ),
    ]
      .filter((e) => e.offsetParent !== null && e.textContent.trim())
      .map((e) => e.textContent.trim()),
    text: document.body.innerText,
    overflow: document.documentElement.scrollWidth - window.innerWidth,
  }));
  assert.deepEqual(seen.notices, [], `${where}: a warning shows`);
  assert.doesNotMatch(seen.text, WRONG, `${where}: wrong text`);
  assert.ok(seen.overflow <= 0, `${where}: the page is ${seen.overflow}px too wide`);
  assert.deepEqual(errors, [], `${where}: browser errors`);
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

/** What left the wallet on chain is exactly what the page said; the fee Safe got the Kestrel fee. */
async function checkChain(w, before, answer, where) {
  const after = await balances(w);
  const hashes = w.sent.slice(before.sent);
  let gas = 0n;
  for (const hash of hashes) {
    const r = await pub.waitForTransactionReceipt({ hash });
    assert.equal(r.status, "success", `${where}: ${hash} failed`);
    gas += r.gasUsed * r.effectiveGasPrice;
  }
  const eth = answer.pay.asset === "ETH";
  const paid = BigInt(answer.pay.amount);
  assert.equal(before.usdg - after.usdg, eth ? 0n : paid, `${where}: USDG that left the wallet`);
  assert.equal(before.eth - after.eth - gas, eth ? paid : 0n, `${where}: ETH that left the wallet`);
  const got = eth ? after.safeEth - before.safeEth : after.safeUsdg - before.safeUsdg;
  if (!eth) assert.equal(got, BigInt(answer.fees.kestrelFeeMicros), `${where}: fee Safe`);
  return { asset: answer.pay.asset, paid, fee: got, transactions: hashes.length };
}

const answerTo = (page, method, re) =>
  page.waitForResponse(
    (r) => r.request().method() === method && re.test(new URL(r.url()).pathname),
    { timeout: 30_000 },
  );

const EMAIL = (name) => `${name.toLowerCase()}@recipient.test`;

/** Opens the checkout, fills the form, connects the wallet and gets a quote. */
async function quote(page, name, asset) {
  await page.goto(`${SITE}/checkout`, { waitUntil: "networkidle" });
  await page.locator("form .pick input").first().check();
  await page.getByLabel("Amount (USD)").fill("50");
  await page.getByLabel("Recipient email").fill(EMAIL(name));
  await page.getByLabel("Cardholder name").fill("Test Buyer");
  await page.getByLabel(`${asset} on Robinhood Chain`).check();
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await page.getByRole("menuitem", { name: "Browser wallet" }).click();
  await page.getByText("Wallet balance on Robinhood Chain").waitFor();
  const res = answerTo(page, "POST", /^\/v1\/checkout\/quote$/);
  await page.getByRole("button", { name: "Get a quote" }).click();
  const answer = await (await res).json();
  assert.ok((await res).ok(), `no quote: ${JSON.stringify(answer)}`);
  await page.locator("table.decoded").waitFor();
  // the wallet's capabilities and balances are read after the quote shows
  await page.waitForTimeout(1_000);
  return answer;
}

async function waitStatus(page, status, where) {
  const strong = page.locator(".order-facts strong").first();
  const end = Date.now() + 120_000;
  let last = "";
  while (Date.now() < end) {
    last = await strong.innerText().catch(() => last);
    if (last === status) return;
    assert.ok(!["review", "expired", "refunded"].includes(last), `${where}: order went to ${last}`);
    await sleep(500);
  }
  assert.fail(`${where}: still "${last}" after 2 minutes, expected "${status}"`);
}

async function mailTo(to, subjectOrText, after = 0) {
  for (let i = 0; i < 120; i++) {
    const list = (await json(`${STANDINS}/inbox?json&to=${encodeURIComponent(to)}`)).slice(after);
    const hit = list.find((m) => subjectOrText.test(m.text));
    if (hit) return { ...hit, text: hit.text };
    await sleep(500);
  }
  assert.fail(`no mail to ${to} matching ${subjectOrText}`);
}

const shot = (page, name) =>
  page.screenshot({ path: path.join(results, `${name}.png`), fullPage: true });

/** Presses the pay button of `scope` and waits for the order page of that payment. */
async function payAndCheck(page, scope, button, wallet, answer, where) {
  const before = await balances(wallet);
  await scope.getByRole("button", { name: button }).click();
  await page
    .waitForURL((u) => u.pathname === `/order/${answer.orderId}`, { timeout: 60_000 })
    .catch(async () => {
      assert.fail(
        `${where}: no order page after paying. The page says: ${(await scope.innerText()).slice(-700)}`,
      );
    });
  return checkChain(wallet, before, answer, where);
}

/**
 * Presses "Load the card" as soon as the page offers it. When the API refuses, that is recorded in `problems` (the
 * case fails), and the buyer presses again once the Provider has issued the card, so the later steps are still tested.
 */
async function buildLoad(page, panel, orderId, errors, problems) {
  const cardOf = async () =>
    (await json(`${STANDINS}/state`)).cards.find((c) => c.client_card_ref === orderId);
  const atProvider = (await cardOf()).issue_status;
  if (atProvider !== "issued")
    problems.push(`the page says the card is issued while the Provider says ${atProvider}`);
  for (let attempt = 0; ; attempt++) {
    const res = answerTo(page, "POST", /^\/v1\/checkout\/[^/]+\/topup$/);
    await panel.getByRole("button", { name: "Load the card" }).click();
    const answer = await res;
    if (answer.ok()) {
      await panel.locator("table.decoded").waitFor();
      return answer.json();
    }
    const says = await panel.getByRole("alert").innerText();
    problems.push(`"Load the card" was refused (${answer.status()}): "${says}"`);
    assert.ok(attempt === 0 && atProvider !== "issued", problems.join("; "));
    while ((await cardOf()).issue_status !== "issued") await sleep(500);
    errors.length = 0;
  }
}

// ---------------------------------------------------------------- a whole purchase

async function purchase(browser, name, width, { asset, batches }) {
  const wallet = makeWallet(name, batches);
  const { context, page, errors } = await openPage(browser, width, wallet);
  const problems = [];
  try {
    // 1. the quote
    const first = await quote(page, name, asset);
    const review = page.locator("aside.review");
    assert.equal(first.pay.asset, asset);
    assert.equal(first.topupRequired, true, "a two-step card was expected");
    await checkFees(review, first, "quote");
    await checkPay(review, first, "quote");
    await clean(page, errors, "quote");
    await shot(page, `${name}-1-quote`);

    // 2. the first payment
    const one = await payAndCheck(page, review, "Pay and sign", wallet, first, "first payment");
    const firstPrompts = wallet.prompts.map((p) => p.method);
    await page.getByText("It is recorded against this order.").waitFor();
    await clean(page, errors, "order, just paid");
    await waitStatus(page, "issued", "card order");
    await checkFees(page.locator(".page"), first, "issued order");
    await clean(page, errors, "issued order");
    await shot(page, `${name}-2-issued`);

    // the buyer comes back days later: the quote is gone, and the stored order still loads the card
    if (batches && asset === "USDG") {
      const gone = execFileSync("redis-cli", [
        ...["-u", need("REDIS_URL"), "DEL", `checkout:order:${first.orderId}`],
      ]);
      assert.equal(String(gone).trim(), "1", "the quote was not there to remove");
      await page.reload();
      await waitStatus(page, "issued", "card order without its quote");
      const stored = await json(`${API}/v1/checkout/${first.orderId}`);
      assert.deepEqual([stored.quoteExpired, stored.calls], [true, []]);
      await clean(page, errors, "order without its quote");
      await shot(page, `${name}-2b-later`);
    }

    // 3. the second payment
    const panel = page.locator(".topup-leg");
    assert.equal(await panel.getByLabel("Amount to load (USD)").inputValue(), "50.00");
    const second = await buildLoad(page, panel, first.orderId, errors, problems);
    await checkFees(panel, second, "load payment");
    await checkPay(panel, second, "load payment");
    // the first page estimated this payment; only the bridge fee was left out
    const estimate =
      BigInt(first.topupEstimate.providerMicros) + BigInt(first.topupEstimate.kestrelFeeMicros);
    assert.equal(
      BigInt(second.fees.totalMicros) - BigInt(second.fees.relayFeeMicros),
      estimate,
      "estimate of the load payment",
    );
    await clean(page, errors, "load payment");
    await shot(page, `${name}-3-load`);
    const two = await payAndCheck(
      page,
      panel,
      "Load the card and sign",
      wallet,
      second,
      "load payment",
    );
    await waitStatus(page, "fulfilled", "load order");
    await clean(page, errors, "load order");
    await page.getByRole("link", { name: first.orderId }).click();
    await page.waitForURL((u) => u.pathname === `/order/${first.orderId}`);
    await waitStatus(page, "fulfilled", "card order");
    await clean(page, errors, "final order");
    await shot(page, `${name}-4-final`);

    // the Provider holds the card with the balance that was sold
    const state = await json(`${STANDINS}/state`);
    assert.deepEqual(state.problems, [], "the stand-ins report a problem");
    assert.equal(state.unauthorized, 0);

    // 4. the recipient, in a browser of their own
    const link = /(http:\/\/localhost:\d+\/card#\S+)/.exec(
      (await mailTo(EMAIL(name), /\/card#/)).text,
    )[1];
    const card = await recipient(browser, width, name, link, state);
    return { one, two, firstPrompts, card, problems };
  } catch (e) {
    await shot(page, `${name}-failed`).catch(() => {});
    throw e;
  } finally {
    await context.close();
  }
}

async function recipient(browser, width, name, link, state) {
  const { context, page, errors } = await openPage(browser, width, null);
  try {
    await page.goto(link, { waitUntil: "networkidle" });
    await page.locator("#main").getByLabel("Email").fill(EMAIL(name));
    const had = (await json(`${STANDINS}/inbox?json&to=${encodeURIComponent(EMAIL(name))}`)).length;
    await page.getByRole("button", { name: "Email me a code" }).click();
    await page.getByLabel("Code").waitFor();
    const code = /\b(\d{6})\b/.exec((await mailTo(EMAIL(name), /\b\d{6}\b/, had)).text)[1];
    await page.getByLabel("Code").fill(code);
    await page.getByRole("button", { name: "Open my card" }).click();
    await page.getByRole("button", { name: "Copy card number" }).waitFor();
    const shown = await page.locator(".own-card dd").allInnerTexts();
    const card = state.cards.find((c) => shown[0].endsWith(c.last4));
    assert.ok(card, `no card ends in ${shown[0].slice(-4)}`);
    // the stand-in's fake test number, expiry and code
    assert.deepEqual(shown, [`2221 0000 0000 ${card.last4}`, "12/29", "123", "$50.00"]);
    assert.equal(Number(card.balance), 50, "the balance on the card");
    await clean(page, errors, "recipient's card");
    await shot(page, `${name}-5-card`);
    // what the browser may keep for the Back button holds no card
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
    assert.equal(await page.getByRole("button", { name: "Copy card number" }).count(), 0);
    assert.ok(!(await page.content()).includes(shown[0]), "the card number stayed on the page");
    return `50.00 on a card ending ${card.last4}`;
  } finally {
    await context.close();
  }
}

// ---------------------------------------------------------------- too little money

/** The page says it plainly, offers no payment, and nothing reaches the wallet. */
async function refused(page, scope, button, wallet, before) {
  const pay = scope.getByRole("button", { name: button });
  if (await pay.isEnabled()) {
    await pay.click();
    await page.waitForTimeout(6_000);
  }
  const text = await scope.innerText();
  const asked = wallet.prompts.length - before.prompts;
  assert.equal(
    wallet.sent.length,
    before.sent,
    `the short wallet sent ${wallet.sent.length - before.sent} transaction(s); the page says: ${text.slice(-500)}`,
  );
  assert.equal(
    asked,
    0,
    `the short wallet was asked ${asked} time(s); the page says: ${text.slice(-500)}`,
  );
  assert.match(
    text,
    /holds less (USDG|ETH) on Robinhood Chain than this total/,
    "no plain message",
  );
}

async function tooLittle(browser, name, width, { asset, batches }) {
  const wallet = makeWallet(name, batches);
  const { context, page } = await openPage(browser, width, wallet);
  try {
    await quote(page, name, asset);
    const review = page.locator("aside.review");
    await refused(page, review, "Pay and sign", wallet, { sent: 0, prompts: 0 });
    await shot(page, `${name}-refused`);
    return { note: "refused before the wallet was asked" };
  } catch (e) {
    await shot(page, `${name}-failed`).catch(() => {});
    throw e;
  } finally {
    await context.close();
  }
}

/** Enough for the first payment, not for the second. */
async function tooLittleToLoad(browser, name, width) {
  const wallet = makeWallet(name, false);
  const { context, page, errors } = await openPage(browser, width, wallet);
  try {
    const first = await quote(page, name, "USDG");
    await clean(page, errors, "quote");
    await payAndCheck(
      page,
      page.locator("aside.review"),
      "Pay and sign",
      wallet,
      first,
      "first payment",
    );
    await waitStatus(page, "issued", "card order");
    const panel = page.locator(".topup-leg");
    // an early refusal is reported by the purchases above
    await buildLoad(page, panel, first.orderId, errors, []);
    await page.waitForTimeout(1_000);
    const before = { sent: wallet.sent.length, prompts: wallet.prompts.length };
    await refused(page, panel, "Load the card and sign", wallet, before);
    await shot(page, `${name}-refused`);
    return { note: "the second payment is refused before the wallet is asked" };
  } catch (e) {
    await shot(page, `${name}-failed`).catch(() => {});
    throw e;
  } finally {
    await context.close();
  }
}

// ---------------------------------------------------------------- the run

const cases = [];
for (const width of [390, 1280]) {
  const add = (kind, what, o) =>
    cases.push({
      name: `${kind}${width}`,
      what: `${what}, ${width}px`,
      run: (b, n) => purchase(b, n, width, o),
    });
  add("batchUsdg", "USDG, wallet that batches", { asset: "USDG", batches: true });
  add("permitUsdg", "USDG, wallet that does not (permit)", { asset: "USDG", batches: false });
  add("batchEth", "ETH, wallet that batches", { asset: "ETH", batches: true });
  add("plainEth", "ETH, wallet that does not", { asset: "ETH", batches: false });
}
cases.push(
  {
    name: "noUsdg",
    what: "too little USDG",
    run: (b, n) => tooLittle(b, n, 390, { asset: "USDG", batches: false }),
  },
  {
    name: "noEth",
    what: "too little ETH",
    run: (b, n) => tooLittle(b, n, 1280, { asset: "ETH", batches: true }),
  },
  {
    name: "onlyFirst",
    what: "too little for the second payment",
    run: (b, n) => tooLittleToLoad(b, n, 390),
  },
);

(async () => {
  assert.match(
    await pub.request({ method: "web3_clientVersion" }),
    /anvil/,
    "the chain is not anvil",
  );
  const wanted = process.argv.slice(2);
  const run = wanted.length ? cases.filter((c) => wanted.includes(c.name)) : cases;
  assert.ok(run.length, `no such case; choose from ${cases.map((c) => c.name).join(", ")}`);
  const money = (p) =>
    p.asset === "ETH" ? `${viem.formatEther(p.paid)} ETH` : `${viem.formatUnits(p.paid, 6)} USDG`;
  const browser = await launch();
  let failed = 0;
  for (const c of run) {
    try {
      const r = await c.run(browser, c.name);
      if (r.note) console.log(`PASS ${c.name} (${c.what}): ${r.note}`);
      else {
        if (r.problems.length) failed++;
        console.log(
          `${r.problems.length ? `FAIL ${c.name} (${c.what}): ${r.problems.join("; ")}. The rest of the purchase completed` : `PASS ${c.name} (${c.what})`}: first ${money(r.one)} in ${r.one.transactions} tx [${r.firstPrompts.join(", ")}], ` +
            `second ${money(r.two)} in ${r.two.transactions} tx, fee ${viem.formatUnits(r.two.fee, 6)} USDG; ${r.card}`,
        );
      }
    } catch (e) {
      failed++;
      console.log(`FAIL ${c.name} (${c.what}): ${e.message}`);
    }
  }
  await browser.close();
  console.log(
    `purchase: ${run.length - failed} of ${run.length} passed; screenshots in web/checks/results/purchase`,
  );
  process.exit(failed ? 1 : 0);
})();

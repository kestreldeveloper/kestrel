import React, { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  ArrowDownUp,
  BookOpen,
  Building2,
  ChevronDown,
  CreditCard,
  FileSpreadsheet,
  FlaskConical,
  Flag,
  Globe,
  LifeBuoy,
  ListChecks,
  ReceiptText,
  Search,
  Terminal,
  Wallet,
  Webhook,
  X,
} from "lucide-react";
import { Button, CopyButton } from "./components.jsx";
import { sampleCSV } from "./workspace.js";
import { config, isConfiguredAddress } from "../config";
import { DAILY_LIMITS, LIMITS, LOAD_WHERE, TWO_PAYMENTS } from "../lib/batchFacts";

// The guide describes the live product. The parts about the sample workspace (fictional data kept in the browser) are
// shown only by a build that has it (VITE_DEMO=1).
const topics = [
  ...(config.demo ? [] : [["start", "Get started", Flag]]),

  ["sandbox", "Sandbox", FlaskConical],
  ["workflows", "Payout methods", ArrowDownUp],
  ["providers", "Cards & eligibility", CreditCard],
  ["checkout", "Funding routes", Wallet],
  ["fees", "Quotes & fees", ReceiptText],
  ["orders", "Order tracking", ListChecks],
  ["support", "Refunds & support", LifeBuoy],
  ["teams", "Roles & approvals", Building2],
  ["bulk", "Batch payouts", FileSpreadsheet],
  ["ledger", "Ledger & statements", BookOpen],
  ["api", "REST API", Terminal],
  ["events", "Webhooks", Webhook],
  ["launch", "Release plans", Globe],
];

export function Contents({ topics: list = topics, label: navLabel = "Documentation topics" }) {
  const [current, setCurrent] = useState(list[0][0]);
  const [menu, setMenu] = useState(false);
  const [filter, setFilter] = useState("");
  const [index, setIndex] = useState({});
  const menuButton = useRef(null);
  const nav = useRef(null);

  useEffect(() => {
    const sections = list.map(([id]) => document.getElementById(id));
    setIndex(Object.fromEntries(sections.map((el) => [el.id, el.textContent.toLowerCase()])));
    let frame = 0;
    function sync() {
      frame = 0;
      const top = window.innerWidth < 810 ? 162 : 130;
      const visible = sections.filter((el) => el.getBoundingClientRect().top <= top);
      setCurrent(visible.at(-1)?.id || list[0][0]);
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(sync);
    }
    sync();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [list]);

  useEffect(() => {
    if (!menu) return;
    const dismiss = (e) => {
      if (!nav.current?.contains(e.target)) setMenu(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [menu]);

  const query = filter.trim().toLowerCase();
  const results = list.filter(
    ([id, name]) => name.toLowerCase().includes(query) || index[id]?.includes(query),
  );
  function go(id) {
    setMenu(false);
    setFilter("");
    setCurrent(id);
    const target = document.getElementById(id);
    target?.focus({ preventScroll: true });
    if (location.hash === "#" + id) target?.scrollIntoView();
    else location.hash = id;
  }
  const label = list.find(([id]) => id === current)[1];
  return (
    <nav
      ref={nav}
      className="kd-contents"
      aria-label={navLabel}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        if (filter) setFilter("");
        else if (menu) {
          setMenu(false);
          menuButton.current.focus();
        }
      }}
    >
      <button
        type="button"
        className="kd-mobile-toggle"
        ref={menuButton}
        aria-expanded={menu}
        aria-controls="kd-index"
        onClick={() => {
          if (!menu) nav.current.scrollIntoView({ behavior: "instant", block: "start" });
          setMenu((v) => !v);
        }}
      >
        <BookOpen size={16} /> {label} {menu ? <X size={16} /> : <ChevronDown size={17} />}
      </button>
      <div id="kd-index" className={menu ? "kd-open" : ""}>
        <label className="kd-search">
          <Search size={16} />
          <input
            type="search"
            placeholder="Search docs"
            aria-label="Search docs"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && results.length) go(results[0][0]);
            }}
          />
        </label>
        {query && (
          <span role="status" className="kd-matches">
            {results.length
              ? results.length + (results.length === 1 ? " topic" : " topics")
              : "No matching topics"}
          </span>
        )}
        {results.map(([id, text, Icon]) => (
          <a
            href={"#" + id}
            key={id}
            aria-current={current === id ? "location" : undefined}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              go(id);
            }}
          >
            <Icon size={16} strokeWidth={1.6} />
            {text}
          </a>
        ))}
      </div>
    </nav>
  );
}

export function Topic({ id, title, children }) {
  return (
    <section className="kd-topic" id={id} tabIndex={-1} aria-labelledby={id + "-title"}>
      <h2 id={id + "-title"}>{title}</h2>
      {children}
    </section>
  );
}

export function Facts({ rows, mono = false }) {
  return (
    <dl className={"kd-facts" + (mono ? " kd-mono" : "")}>
      {rows.map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Sample({ name, text }) {
  return (
    <div className="kd-sample">
      <div>
        <span>{name}</span>
        <CopyButton value={text} />
      </div>
      <pre tabIndex={0} aria-label={name}>
        <code>{text}</code>
      </pre>
    </div>
  );
}

const request = JSON.stringify(
  {
    buyer: "YOUR_PAYING_ADDRESS",
    productId: "PRODUCT_ID_FROM_CATALOG",
    amountUsd: "250.00",
    recipientEmail: "alex@example.com",
    payWith: "USDG",
    costCenter: "Studio",
    memo: "September project",
  },
  null,
  2,
);

/** The columns of the live upload (app/src/modules/batches/rows.ts). */
const batchCSV = [
  "product,amount,recipient_email,memo,cost_center,region",
  "visa_online,250,alex@example.com,September project,Studio,",
  "visa_online,250,jamie@example.com,September project,Studio,",
  "visa_online,250,sam@example.com,September project,Studio,",
].join("\n");

// Paths the API serves (docs.test.ts checks them against its OpenAPI description).
const routes = [
  [
    "GET",
    "/v1/catalog",
    "Browse products with their region, amounts, fees, expiry and provider rules",
  ],
  ["POST", "/v1/orgs/{id}/checkout/quote", "Build a card order for your organization to sign"],
  ["GET", "/v1/checkout/{id}", "Follow an order by its ID"],
  ["GET", "/v1/ledger", "Retrieve organization ledger entries"],
];

function SampleWorkspace() {
  return (
    <Topic id="sandbox" title="Try a sample payout">
      <p>
        This workspace runs in your browser. Try a single card, review a CSV, switch roles, explore
        sample inventory or export a ledger. Use fictional names and email addresses.
      </p>
      <ol className="kd-steps">
        <li>
          Open <a href="/dashboard/cards">Cards</a> and choose <strong>New payout</strong>. Enter a
          sample recipient and a $250 card value.
        </li>
        <li>
          Review the quote and simulate delivery. With the default policy, a $500 payout goes to{" "}
          <a href="/dashboard/approvals">Approvals</a> first.
        </li>
        <li>
          Open the payout for details, then check the <a href="/dashboard/ledger">ledger</a>. Reset
          sample records in <a href="/dashboard/settings">Settings</a>.
        </li>
      </ol>
      <aside className="kd-note">
        <strong>Preview only</strong>Changes stay in local storage. No account authentication,
        wallet signature, payment, card issuance or email delivery takes place. The rest of this
        guide describes the live product.
      </aside>
    </Topic>
  );
}

function GetStarted() {
  return (
    <>
      <Topic id="start" title="Send your first card">
        <p>
          The workspace places real orders. Your wallet signs a payment, the provider issues the
          card and the recipient gets an email. Use real details, and check the recipient’s address
          before you pay.
        </p>
        <ol className="kd-steps">
          <li>
            Open the <a href="/dashboard">workspace</a> and sign in with a passkey or a wallet.
            Create an organization, or join one with an invite.
          </li>
          <li>
            Choose <strong>New payout</strong>, then a card, an amount and a recipient. If your
            policy asks for approval, the request waits in{" "}
            <a href="/dashboard/approvals">Approvals</a>.
          </li>
          <li>
            Review the quote and sign the payment in your wallet. If the order page then asks for a
            second payment, that one loads the card.
          </li>
          <li>
            Follow the order on its own page and find the record in the{" "}
            <a href="/dashboard/ledger">ledger</a>.
          </li>
        </ol>
      </Topic>

      <Topic id="sandbox" title="Test without paying">
        <p>
          The workspace has no test mode. Developers can use the{" "}
          <a href="/developers#sandbox">sandbox</a> instead: a separate API on Robinhood Chain
          testnet with a mock card provider and its own keys. No money moves there and no card is
          real.
        </p>
      </Topic>
    </>
  );
}

export function Docs() {
  return (
    <div className="kd">
      <header className="kd-hero">
        <div>
          <span className="kd-brow">
            Documentation <span /> Robinhood Chain
          </span>
          <h1>Prepaid payouts on Robinhood Chain</h1>
          <p>
            Follow a card from the first quote to the recipient’s inbox, or plan an API integration
            for your team.
          </p>
        </div>
        <Button href="/dashboard">
          {config.demo ? "Open the sandbox" : "Open workspace"} <ArrowUpRight size={16} />
        </Button>
      </header>
      <div className="kd-layout">
        <Contents />
        <article className="kd-body">
          {config.demo ? <SampleWorkspace /> : <GetStarted />}

          <Topic id="workflows" title="Choose a payout method">
            <p>
              Kestrel is for companies, agencies, creators and DAOs that pay people with virtual
              prepaid cards. A recipient needs an email address and a cardholder name. They can
              receive a card without a bank account.
            </p>
            <div className="kd-options">
              {[
                [CreditCard, "Single card", "Pay one contractor or send a reward.", "#providers"],
                [FileSpreadsheet, "CSV batch", "Review a whole team’s payouts together.", "#bulk"],
                [Terminal, "API", "Send requests from your own product.", "#api"],
              ].map(([Icon, name, text, href]) => (
                <a key={name} href={href}>
                  <Icon size={21} />
                  <strong>
                    {name}
                    <ArrowRight size={15} />
                  </strong>
                  <span>{text}</span>
                </a>
              ))}
            </div>
          </Topic>

          <Topic id="providers" title="Who issues the card?">
            <p>
              Kestrel distributes prepaid cards, routes orders and tracks delivery. A licensed
              program provider’s sponsoring bank issues the card under Visa or Mastercard rules.
              Kestrel holds no customer funds and handles no fiat transfers.
            </p>
            <h3>Before choosing a card</h3>
            <p>
              Select a network the provider offers, a supported region and the face value. Check the
              product rules before <a href="#checkout">funding the order</a>. The provider sets the
              fees, expiry, limits and prohibited uses.
            </p>
            <Facts
              rows={[
                [
                  "Region & limits",
                  "Merchant and country restrictions apply. A limit such as $1,000 per seven days is an example. The provider sets the actual limits and may change eligibility by region.",
                ],
                [
                  "Card use",
                  "No ATM withdrawals or cash-out. The wallet that paid for a card can load it again, from its order page or, for a card bought in a batch, through the API, within the card’s range and daily limits. Some programs also exclude subscriptions or money transfers.",
                ],
                [
                  "Identity",
                  "The network requires a cardholder name. Standard cards may be available without ID verification within program limits. Higher limits and metal cards require provider onboarding.",
                ],
              ]}
            />
            <p>
              Kestrel tracks the provider card ID, status and last four digits. Recipient emails are
              encrypted while they wait to be used and deleted after that. The{" "}
              <a href="/privacy">Privacy Policy</a> says when.
            </p>
            <a className="kd-more" href="/blog/card-rules">
              Read the card rules guide <ArrowUpRight size={14} />
            </a>
          </Topic>

          <Topic id="checkout" title="How funding reaches the provider">
            <p>
              Relay routes the exact invoiced amount to the provider in its requested currency. A
              separate transfer pays Kestrel’s fee in USDG. The buyer pays from their own account,
              so Kestrel never holds the card price.
            </p>
            <Facts
              rows={[
                [
                  "USDG",
                  "Pay directly in Global Dollar on Robinhood Chain. Quotes use $1 per USDG with six decimal places.",
                ],
                [
                  "ETH",
                  " If the Chainlink ETH/USD price and the Relay quote differ by more than 0.5%, checkout requests a fresh price.",
                ],
                [
                  "Other chains",
                  "Bridge USDC from Base, Arbitrum or Ethereum, or USDT from BNB Chain, via Relay. The funds arrive as USDG on Robinhood Chain. Relay handles confirmation on the origin network.",
                ],
              ]}
            />
            <h3>Signing options</h3>
            <p>
              The site checks every destination and amount before it asks for a signature, and
              refuses any call that does not match the total shown. For USDG, a wallet that supports
              EIP-5792 (<code>wallet_sendCalls</code>) signs the exact approval, the Relay deposit
              and the fee as one batch. If the batch fails, none of them takes effect.
            </p>
            <p>
              {config.checkout ? (
                <>
                  Other wallets can use the <code>KestrelCheckout</code> contract: one permit
                  signature and one transaction.
                </>
              ) : (
                <>
                  Other wallets send those transactions one after another. The{" "}
                  <code>KestrelCheckout</code> contract, which will need one permit signature and
                  one transaction, is not deployed yet.
                </>
              )}{" "}
              An ETH payment is two transactions, the deposit and the fee. Your wallet pays the
              network gas in ETH.
            </p>
            <p className="kd-small">
              Robinhood Chain is an Arbitrum Orbit L2. Mainnet ID <code>4663</code> and testnet ID{" "}
              <code>46630</code>. Every payment to Kestrel settles on this network. There is no
              Kestrel token.
            </p>
          </Topic>

          <Topic id="fees" title="Read the quote before signing">
            <p>
              The quote shows the face value, provider fee, Relay routing or bridge fee, Kestrel
              fee, total due and maximum payable. The provider invoice and prepared payment
              determine those amounts.
            </p>
            <Facts
              rows={[
                [
                  "Price lock",
                  "Quotes last 15 minutes. Checkout needs at least 10 minutes left on the provider invoice to prepare a payment. Refresh an expired quote before signing.",
                ],
              ]}
            />
          </Topic>

          <Topic id="orders" title="Track payment and delivery">
            <p>
              An order and its card have separate histories. A payment can settle before the
              provider sends the card.
            </p>
            <Facts
              mono
              rows={[
                ["quoted", "The product, invoice and route have a price."],
                [
                  "built",
                  "The payment is ready for signature. Each order can have one open payment.",
                ],
                [
                  "landed",
                  "One block on Robinhood Chain confirms the receipt and the buyer’s exact USDG transfer to the Relay depository.",
                ],
                ["bridged", "Relay confirms that the route succeeded."],
                ["paid", "The provider confirms payment of its invoice."],
                ["issued", "The card exists with a zero balance until the payment that loads it."],
                ["fulfilled", "The provider completes issuance and delivery."],
                ["expired", "The payment window has closed."],
                ["review", "A payment or fulfilment issue needs investigation. Do not pay again."],
                ["refunded", "A refund has been recorded against the order."],
              ]}
            />
            <p>
              Provider card states are <code>pending</code>, <code>delivered</code>,{" "}
              <code>activated</code>, <code>cancelled</code> and <code>failed</code>. The current
              Provider does not report activation. Delivery time depends on the provider.
            </p>
            <p>
              Kestrel stores a receipt for each order that lands: its transaction, amount and fee.{" "}
              {isConfiguredAddress(config.kestrel.ReceiptAnchor) ? (
                <>
                  Every hour, the <code>ReceiptAnchor</code> contract records a Merkle root of the
                  receipts on Robinhood Chain.
                </>
              ) : (
                <>
                  The <code>ReceiptAnchor</code> contract, which will record a Merkle root of them
                  on Robinhood Chain every hour, is not deployed yet.
                </>
              )}
            </p>
            <p className="kd-small">
              The public RPC keeps only about ten minutes of state history, so receipts are stored
              as they arrive. The <a href="/contracts">contracts page</a> lists the deployed
              addresses.
            </p>
          </Topic>

          <Topic id="support" title="Cancellations, refunds and support">
            <p>Payments settle on Robinhood Chain and are final.</p>
            <Facts
              rows={[
                [
                  "Paid but unfulfilled",
                  "A failed delivery after payment goes to review. Refunds for unfulfilled orders return to the paying wallet in USDG on Robinhood Chain, even when the original asset was different.",
                ],
                [
                  "Failed bridge",
                  "Relay handles the refund directly to the paying wallet if a bridge fails.",
                ],
                [
                  "Checkout paused",
                  "If the route is unavailable or the chain’s single sequencer stalls before checkout, new payments pause without a charge.",
                ],
              ]}
            />
            <aside className="kd-note">
              <strong>Still waiting after 30 minutes?</strong> A stuck Relay route goes to review.
              Keep the support ID and do not pay a second time.
            </aside>
            <p>
              Look up an order by its order ID on the <a href="/order">order page</a>, and quote
              that ID when you ask for help. An email address does not find an order. Support cannot
              see the card credentials.
            </p>
          </Topic>

          <Topic id="teams" title="Set roles and approval rules">
            <p>
              Members join by invite and sign in with a passkey or a wallet. Owners confirm each
              change to members, policy, API keys and webhooks with a fresh signature.
            </p>
            <Facts
              rows={[
                ["Owner", "Manage membership, spend policy and integrations."],
                ["Buyer", "Prepare single orders or batches within policy."],
                ["Approver", "Review and sign requests that meet the approval threshold."],
                ["Viewer", "Read records and export ledger data."],
                [
                  "API",
                  "Use scoped credentials to submit requests. The organization retains signing authority.",
                ],
              ]}
            />
            <p>
              Set a per-card cap, budget period and amount, approval threshold, allowed products and
              regions. Require a memo or cost center where needed. The server checks policy on every
              request, including batches.
            </p>
            <p>
              For example, a policy can ask for two approvals above $500. Each approver signs with
              their own passkey or wallet, before anything is paid. The audit log records who
              changed members, keys and policy.
            </p>
            <a className="kd-more" href="/dashboard/team">
              {config.demo ? "Preview team roles" : "Manage team roles"} <ArrowUpRight size={14} />
            </a>
          </Topic>

          <Topic id="bulk" title="Prepare a batch">
            {config.demo ? (
              <>
                <p>
                  The browser demo accepts a CSV with <code>email</code>, <code>name</code> and{" "}
                  <code>amount</code>. Optional columns include <code>costCenter</code> (or{" "}
                  <code>cost_center</code>), <code>memo</code> and <code>design</code>. The demo
                  accepts up to 500 recipients per batch.
                </p>
                <Sample name="Sample CSV" text={sampleCSV} />
                <p>These three $250 payouts total $750 before fees.</p>
              </>
            ) : (
              <>
                <p>
                  Upload a CSV with <code>product</code>, <code>amount</code> and{" "}
                  <code>recipient_email</code>. The columns <code>memo</code>,{" "}
                  <code>cost_center</code> and <code>region</code> are optional. A file holds at
                  most {LIMITS.batchRows} cards. Product ids come from the catalog. {DAILY_LIMITS}
                </p>
                <Sample name="Batch CSV" text={batchCSV} />
                <p>These three $250 cards total $750 before fees.</p>
              </>
            )}
            <h3>From validation to reporting</h3>
            <ol className="kd-steps">
              <li>
                Kestrel checks each row: product, amount, email, region, your policy, and repeats of
                the same card for the same recipient.
              </li>
              <li>
                Review the total. If your policy asks for approval, approvers sign for the whole
                batch. Then the buyer pays it from a wallet.
              </li>
              <li>
                {TWO_PAYMENTS} {LOAD_WHERE}
              </li>
              <li>
                Use the batch report and webhooks to reconcile results. A paid row that fails enters{" "}
                <a href="#support">refund review</a>. Successful rows keep their original records.
              </li>
            </ol>
            <a className="kd-more" href="/dashboard/bulk">
              {config.demo ? "Validate a sample CSV" : "Upload a batch"} <ArrowUpRight size={14} />
            </a>
          </Topic>

          <Topic id="ledger" title="Reconcile payouts and statements">
            <p>
              The double-entry ledger records each payment with its asset and chain, the USD value,
              the provider cost, the Kestrel fee, the Relay fee and any refunds. Entries carry the
              cost center.
            </p>
            <p>
              Kestrel compares the ledger, provider invoices and receipts every day. Read a
              statement for any period up to a year as JSON or CSV with <code>GET /v1/ledger</code>,
              or export your orders from the workspace.
            </p>
            <p>
              Payout templates, monthly statements and OpenTelemetry exports are planned and not
              available yet.
            </p>
          </Topic>

          <Topic id="api" title="REST API v1">
            <p>
              An order returns an unsigned payment for your organization to sign, after the policy
              checks. Kestrel never signs on the organization’s behalf.
            </p>
            <div className="kd-routes">
              {routes.map(([method, path, description]) => (
                <div key={path}>
                  <span className={method === "POST" ? "kd-post" : ""}>{method}</span>
                  <code>{path}</code>
                  <span>{description}</span>
                </div>
              ))}
            </div>
            <h3>Request one card</h3>
            <p>Requests are subject to limits per key, organization and IP address.</p>
            <Sample name="POST /v1/orgs/{id}/checkout/quote" text={request} />
            <p className="kd-small">
              Product ids come from <code>GET /v1/catalog</code>. The{" "}
              <a href="/developers#create-order">developers page</a> covers keys, the answer, errors
              and the check to run before signing. There is no spending webhook yet.
            </p>
            <p>
              The API serves its OpenAPI 3.1 description. TypeScript and Python SDKs are in the
              repository, and a <a href="/developers#sandbox">sandbox</a> with a mock provider runs
              on Robinhood Chain testnet.
            </p>
          </Topic>

          <Topic id="events" title="Receive signed webhooks">
            <p>
              Register a destination for HMAC-signed event notifications. Verify signatures against
              the original body, reject stale replays and deduplicate by event ID. A retry may
              arrive after a later event.
            </p>
            <Facts
              mono
              rows={[
                ["order.paid", "The provider invoice has been paid."],
                ["order.review", "The order requires investigation."],
                ["card.delivered", "The provider has delivered the card."],
                [
                  "card.activated",
                  "The current Provider does not report activation, so this event is not sent.",
                ],
                ["card.failed", "The provider reports a failed card."],
                ["batch.completed", "The report is ready. Check every row for its outcome."],
              ]}
            />
            <p>
              Each event has an ID, type, creation time and data. No payload holds a card number. A
              failed delivery is tried again, up to 8 attempts over about 24 hours.
            </p>
            <Button href={config.demo ? "/dashboard/developers" : "/developers#webhooks"} subtle>
              {config.demo ? "Inspect a sample event" : "Read the webhook reference"}{" "}
              <ArrowUpRight size={15} />
            </Button>
          </Topic>

          <Topic id="launch" title="What’s available and what comes later">
            <p>
              Kestrel covers virtual cards, USDG and ETH checkout, Relay funding, passkey and wallet
              approvals, CSV batches, REST endpoints, webhooks, ledger exports, order review and a
              status page.
            </p>
            <p>
              An order is refused when the buyer’s country is blocked or unknown, or when the paying
              wallet is on the sanctions list. New orders can also pause when the provider or Relay
              is unavailable.
            </p>
            <h3>Reserved for later releases</h3>
            <Facts
              rows={[
                [
                  "Card pools",
                  "Phase 2 requires provider support for issued but unassigned cards or a prepaid balance held by the provider in the organization’s name." +
                    (config.demo ? " The workspace shows sample inventory only." : ""),
                ],
                [
                  "Agent checkout",
                  "Phase 2 proposes one HTTP 402 exchange using x402 and a USDG EIP-3009 authorization on Robinhood Chain. This separate payment model requires prefunding and is disabled at launch.",
                ],
                [
                  "Enterprise branding",
                  "White-label delivery is disabled at launch. Custom logos, colors and email or card designs depend on provider support.",
                ],
                [
                  "Executive metal",
                  "Phase 3 proposes a named physical card for organization owners, subject to the provider’s premium program and onboarding.",
                ],
              ]}
            />
            <a className="kd-more" href="/#roadmap">
              Explore the roadmap <ArrowRight size={15} />
            </a>
          </Topic>
        </article>
      </div>
    </div>
  );
}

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

const topics = [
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
    productId: "product_sample",
    amount: 250,
    recipientEmail: "alex@example.com",
    cardholderName: "Alex Lee",
    costCenter: "Studio",
    memo: "September project",
  },
  null,
  2,
);

const routes = [
  ["GET", "/v1/catalog", "Browse products, eligibility and provider rules"],
  ["GET", "/v1/ledger", "Retrieve organization ledger entries"],
];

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
          Open the sandbox <ArrowUpRight size={16} />
        </Button>
      </header>
      <div className="kd-layout">
        <Contents />
        <article className="kd-body">
          <Topic id="sandbox" title="Try a sample payout">
            <p>
              This workspace runs in your browser. Try a single card, review a CSV, switch roles,
              explore sample inventory or export a ledger. Use fictional names and email addresses.
            </p>
            <ol className="kd-steps">
              <li>
                Open <a href="/dashboard/cards">Cards</a> and choose <strong>New payout</strong>.
                Enter a sample recipient and a $250 card value.
              </li>
              <li>
                Review the quote and simulate delivery. With the default policy, a $500 payout goes
                to <a href="/dashboard/approvals">Approvals</a> first.
              </li>
              <li>
                Open the payout for details, then check the <a href="/dashboard/ledger">ledger</a>.
                Reset sample records in <a href="/dashboard/settings">Settings</a>.
              </li>
            </ol>
            <aside className="kd-note">
              <strong>Preview only</strong>Changes stay in local storage. No account authentication,
              wallet signature, payment, card issuance or email delivery takes place. The rest of
              this guide describes the planned product.
            </aside>
          </Topic>

          <Topic id="workflows" title="Choose a payout method">
            <p>
              Kestrel is designed for companies, agencies, creators and DAOs that pay people with
              virtual prepaid cards. A recipient needs an email address and a cardholder name. They
              can receive a card without a bank account.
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
              product rules before <a href="#checkout">funding the order</a>. The catalogue and API
              must show the provider’s exact terms, including fees, expiry, limits and prohibited
              uses.
            </p>
            <Facts
              rows={[
                [
                  "Region & limits",
                  "Merchant and country restrictions apply. A limit such as $1,000 per seven days is an example. The provider sets the actual limits and may change eligibility by region.",
                ],
                [
                  "Card use",
                  "Standard cards are non-reloadable, with no ATM withdrawals or cash-out. Some programs also exclude subscriptions or money transfers.",
                ],
                [
                  "Identity",
                  "The network requires a cardholder name. Standard cards may be available without ID verification within program limits. Higher limits and metal cards require provider onboarding.",
                ],
              ]}
            />
            <p>
              Kestrel tracks the provider card ID, status and last four digits. The plan requires
              encryption of recipient details and retention of order records for as long as the
              provider requires. Recipient emails are scheduled for deletion after a retention
              window unless the organization keeps a roster. The exact window is still open.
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
                  "USDC or USDT",
                  "Bridge from Base, Arbitrum, Ethereum or BNB Chain via Relay. The funds arrive as USDG on Robinhood Chain. Relay handles confirmation on the origin network.",
                ],
              ]}
            />
            <h3>Signing options</h3>
            <p>
              Organizations use a passkey smart account by default. A single ERC-4337 v0.7 operation
              groups the exact USDG approval, Relay deposit, fee transfer and receipt. If that
              operation reverts, none of those transfers take effect. Gas sponsorship is subject to
              daily limits per account and across the service.
            </p>
            <p>
              Individual wallets pay their own ETH gas. The planned <code>KestrelCheckout</code>{" "}
              contract supports an order-bound Permit2 signature or USDG’s EIP-2612 permit.
              Compatible wallets can group calls through EIP-5792 using{" "}
              <code>wallet_sendCalls</code>. The console checks destinations and amounts before
              asking for a signature. Checkout rejects any call that exceeds the displayed total.
            </p>
            <p className="kd-small">
              Robinhood Chain is an Arbitrum Orbit L2. Mainnet ID <code>4663</code> and testnet ID{" "}
              <code>46630</code>. Organization accounts, contracts and receipts use this network.
              There is no Kestrel token.
            </p>
          </Topic>

          <Topic id="fees" title="Read the quote before signing">
            <p>
              The planned quote shows the face value, provider fee, Relay routing or bridge fee,
              Kestrel fee, total due and maximum payable. The provider invoice and prepared payment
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
                ["fulfilled", "The provider completes issuance and delivery."],
                ["expired", "The payment window has closed."],
                ["review", "A payment or fulfilment issue needs investigation. Do not pay again."],
                ["refunded", "A refund has been recorded against the order."],
              ]}
            />
            <p>
              Provider card states are <code>pending</code>, <code>delivered</code>,{" "}
              <code>activated</code>, <code>cancelled</code> and <code>failed</code>. Delivery time
              depends on the provider.
            </p>
            <p>
              The <code>CheckoutReceipt</code> event records the order hash, Relay request ID,
              amount in and fee. Every hour, <code>ReceiptAnchor</code> records a Merkle root for
              the receipts on Robinhood Chain.
            </p>
            <p className="kd-small">
              The integration assumes only about ten minutes of state history on the public RPC. The
              planned indexer records receipts continuously for later lookup.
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
              For a live support request, use the order ID and recipient email to check status.
              Support cannot see the card credentials.
            </p>
          </Topic>

          <Topic id="teams" title="Set roles and approval rules">
            <p>
              An organization uses a Kernel v3.1 passkey smart account or Safe multisig on Robinhood
              Chain. Members join by passkey or wallet. An email address is optional for member
              notices.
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
              For example, two of three approvers could sign with passkeys. Approval comes before
              checkout. The audit log records who took each action.
            </p>
            <a className="kd-more" href="/dashboard/team">
              Preview team roles <ArrowUpRight size={14} />
            </a>
          </Topic>

          <Topic id="bulk" title="Prepare a batch">
            <p>
              The browser demo accepts a CSV with <code>email</code>, <code>name</code> and{" "}
              <code>amount</code>. Optional columns include <code>costCenter</code> (or{" "}
              <code>cost_center</code>), <code>memo</code> and <code>design</code>. The demo accepts
              up to 500 recipients per batch.
            </p>
            <Sample name="Sample CSV" text={sampleCSV} />
            <p>These three $250 payouts total $750 before fees.</p>
            <h3>From validation to reporting</h3>
            <ol className="kd-steps">
              <li>Check duplicate recipients, names, region and limits.</li>
              <li>
                Review the invoices for each row, or one combined invoice where supported. Batch
                size depends on provider limits and the gas required for one operation.
              </li>
              <li>
                Use the batch report and webhooks to reconcile results. A paid row that fails enters{" "}
                <a href="#support">refund review</a>. Successful rows keep their original records.
              </li>
            </ol>
            <a className="kd-more" href="/dashboard/bulk">
              Validate a sample CSV <ArrowUpRight size={14} />
            </a>
          </Topic>

          <Topic id="ledger" title="Reconcile payouts and statements">
            <p>
              The planned double-entry ledger records the USDG payment, original asset and chain,
              USD value, provider cost, Kestrel markup, Relay fee and any refunds. Finance can group
              entries by cost center and match invoices to receipts.
            </p>
            <p>
              Daily reconciliation compares the ledger, provider invoices and onchain receipts. The
              plan includes monthly statements and exports in CSV, JSON and OpenTelemetry (OTel)
              formats.
            </p>
            <p>
              Planned templates cover contractor pay, affiliate commissions, creator rewards, event
              per diems, bounty prizes and community grants. Accounts payable teams can reuse a memo
              and cost center for recurring invoices.
            </p>
          </Topic>

          <Topic id="api" title="REST API v1">
            <p>
              An order returns an unsigned operation or checkout link for the organization to sign
              after policy checks. Kestrel never signs on the organization’s behalf.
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
            <Sample name="POST /v1/cards" text={request} />
            <p className="kd-small">
              Illustrative request body. Product IDs, authentication, exact schemas and errors are
              subject to confirmation. Card listing and spending notifications are proposed
              additions. The v1 contract has no listing route or spending webhook yet.
            </p>
            <p>
              The developer plan includes OpenAPI 3.1, TypeScript and Python SDKs in the repository,
              and a mock provider on Robinhood Chain testnet.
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
                ["card.activated", "The provider reports activation."],
                ["card.failed", "The provider reports a failed card."],
                ["batch.completed", "The report is ready. Check every row for its outcome."],
              ]}
            />
            <p>
              Event records need an ID, timestamp, schema version and organization context. Keep
              full card details out of payloads and logs. Retry handling and replay history are part
              of the planned service.
            </p>
            <Button href="/dashboard/developers" subtle>
              Inspect a sample event <ArrowUpRight size={15} />
            </Button>
          </Topic>

          <Topic id="launch" title="What’s planned for release">
            <p>
              The proposed first release covers virtual cards, USDG and ETH checkout, Relay funding,
              passkeys and Safe approvals, CSV batches, REST endpoints, webhooks, ledger exports,
              order review and a status page.
            </p>
            <p>
              Live purchases depend on provider agreements, verified product rules, functioning
              payments and refund handling. Country checks must block a purchase if the country is
              unknown. Screening covers the paying wallet and any bridge origin addresses. Spending
              and batch checks, partial-failure and duplicate-request tests, and verification of the
              checkout contracts are also required.
            </p>
            <h3>Reserved for later releases</h3>
            <Facts
              rows={[
                [
                  "Card pools",
                  "Phase 2 requires provider support for issued but unassigned cards or a prepaid balance held by the provider in the organization’s name. The workspace shows sample inventory only.",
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

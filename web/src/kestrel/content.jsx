import React, { useEffect, useState } from "react";
import {
  ArrowUpRight,
  ArrowLeft,
  ArrowRight,
  FileText,
  Code2,
  ShieldCheck,
  Mail,
  Users,
  Layers,
  Download,
  Check,
} from "lucide-react";
import {
  SiteNav,
  Footer,
  Badge,
  Button,
  CaseStudy,
  SectionTitle,
  CopyButton,
  download,
} from "./components.jsx";
import { money, toCSV } from "./workspace.js";
import { LEGAL_CONTACT, LEGAL_UPDATED, privacy as privacyPolicy, terms } from "./legal";
import { config } from "../config";
import { DAILY_LIMITS, LIMITS, LOAD_WHERE, TWO_PAYMENTS } from "../lib/batchFacts";
import { Docs } from "./Docs.jsx";
import { Developers } from "./Developers.jsx";
// The workspace the guides link to is the live one; a build with the sample workspace (VITE_DEMO=1) says so instead.
const cta = (live, sample) => (config.demo ? sample : live);
const guides = {
  "provider-and-issuer": {
    label: "Platform essentials",
    title: "Who issues your card, and why it matters.",
    intro: "The provider, the sponsoring bank, and Kestrel each play a different role.",
    parts: [
      [
        "Who does what",
        "The provider’s sponsoring bank issues the card under Visa or Mastercard rules. The provider runs the program. Kestrel distributes the cards, routes orders, applies your organization’s policies and tracks payment and delivery. Your wallet pays the provider’s invoice through Relay and pays Kestrel’s fee separately in USDG. Kestrel holds no card balances.",
      ],
      [
        "What arrives by email",
        "When the card is loaded, Kestrel emails the recipient a private link. They confirm a 6-digit code sent to the same address, then see the card. The email never contains the card number. Kestrel fetches the details from the provider for that moment and does not save them. The provider emails verification codes for online purchases directly to the recipient.",
      ],
      [
        "Check the program before choosing.",
        "Network acceptance is only one part of the decision. Region, card limits, expiry, fees, mobile-wallet support, and prohibited uses depend on the selected program. Those rules must appear before payment.",
      ],
      [
        "Follow the right support path.",
        "Look up an order’s status with its order ID, and quote that ID when you ask for help. Support staff cannot see the card credentials.",
      ],
    ],
    cta: cta("Open your cards", "Explore card records"),
    href: "/dashboard/cards",
  },
  "first-payout": {
    label: "Getting started",
    title: "Your first prepaid payout, step by step.",
    intro: "From choosing a region to checking recipient delivery.",
    parts: [
      [
        "01 · Choose the product",
        "Choose a virtual Visa or Mastercard from the provider’s catalogue, then select a region and face value. Review the limits, fees, expiry and prohibited uses.",
      ],
      [
        "02 · Add the recipient",
        "Enter the recipient’s email and cardholder name. Add a memo and cost center so finance can connect the payout to its purpose. Check spelling before moving to review.",
      ],
      [
        "03 · Review funding",
        "Checkout accepts USDG or ETH on Robinhood Chain. Relay swaps ETH into USDG, or bridges USDC from Base, Arbitrum or Ethereum, or USDT from BNB Chain, into USDG. The quote locks the price for 15 minutes. Review the card value, provider fee, Relay fee, Kestrel fee, total and maximum charge.",
      ],
      [
        "04 · Follow fulfilment",
        " If a route enters review after 30 minutes, keep the support ID and do not pay again.",
      ],
      [
        "05 · Check refund status",
        "Settled payments are final. Only paid, unfulfilled orders qualify for a refund. The paying wallet receives USDG on Robinhood Chain. For a failed bridge, Relay returns funds directly to the payer.",
      ],
    ],
    cta: cta("Create a payout", "Create a sample payout"),
    href: "/dashboard/cards",
  },
  "bulk-payouts": {
    label: "Payout operations",
    title: "One CSV. A whole team of recipients.",
    intro: "Prepare a batch, catch errors, and review your total before funding.",
    parts: [
      [
        "Start with a clear file",
        " It supports quoted commas, escaped quotes and standard line endings.",
      ],
      [
        "Validate before reviewing",
        `Kestrel checks each row for the product, amount, email, region and your policy, and flags a repeat of the same card for the same recipient. A file holds at most ${LIMITS.batchRows} cards. ${DAILY_LIMITS}`,
      ],
      [
        "Approve the batch as a whole",
        "Review the face value and fees. A batch can require approval even when every card falls below the threshold. Drawing from a card pool is planned for phase 2 and depends on provider support.",
      ],
      ["Pay twice: issue, then load", `${TWO_PAYMENTS} ${LOAD_WHERE}`],
      [
        "Recover one row at a time",
        "Each recipient has a separate status. If the provider fails to deliver after payment, the row goes to review. Refunds for unfulfilled rows return to the paying wallet in USDG on Robinhood Chain. Keep the batch report alongside the ledger to reconcile each outcome.",
      ],
    ],
    cta: cta("Prepare a batch", "Prepare a sample batch"),
    href: "/dashboard/bulk",
  },
  "team-approvals": {
    label: "Corporate controls",
    title: "Approvals that keep a team moving.",
    intro: "Give buyers room to work while keeping spend within policy.",
    parts: [
      [
        "Give each member a role",
        "Owners manage the organization, buyers prepare orders, approvers review requests and viewers read records. Members join by invite and sign in with a passkey or a wallet. API keys have their own scopes and go through the same policy checks.",
      ],
      [
        "Set rules before the request",
        "Set a per-card cap, a budget for each period and an approval threshold. A policy can also restrict products and regions or require a memo and cost center. The provider’s limits still apply.",
      ],
      [
        "Approve before funding",
        "The policy sets how many approvers must sign, and above which amount. Each one signs with their own passkey or wallet. The buyer pays after that.",
      ],
      [
        "Keep the decision trail",
        "Each request keeps the approvals it received. The audit log records who changed members, roles, API keys and the policy. Finance can match orders to cost centers and ledger exports.",
      ],
    ],
    cta: cta("Open approvals", "Review sample approvals"),
    href: "/dashboard/approvals",
  },
  "card-rules": {
    label: "Product clarity",
    title: "The card rules to read before you pay.",
    intro: "Region, expiry, wallet support, and prohibited uses belong in every decision.",
    parts: [
      [
        "Region and permitted merchants",
        "The provider sets the eligible regions and merchants for each card. Availability can change. Some programs also exclude subscriptions or money transfers. Check the current terms before choosing a card.",
      ],
      [
        "Limits, expiry, and fees",
        "Check the amount permitted per card and per period, expiry and fees. A program might cap spend at $1,000 in seven days, for example. The provider sets the actual limit. ATM withdrawals and cash-out are excluded. The wallet that paid for a card can load it again, within the card’s range and daily limits.",
      ],
      [
        "Cardholder and onboarding requirements",
        "The network requires a cardholder name. Within the provider’s standard prepaid limits, an eligible recipient can receive a card without a bank account or ID verification. Higher limits and executive metal cards require the provider’s onboarding.",
      ],
      [
        "Mobile wallet availability",
        " Named metal cards for organization owners are planned for phase 3 through the provider’s premium program.",
      ],
    ],
    cta: "Read provider rules",
    href: "/docs#providers",
  },
  "payout-ledger": {
    label: "Finance operations",
    title: "From a payout to a clean ledger.",
    intro: "Keep the amount, asset, memo, and cost center together from the start.",
    parts: [
      [
        "Start with the purpose",
        "A memo and cost center turn an order into an understandable business record. Carry them through batches, receipts, refunds, and exports.",
      ],
      [
        "Track payment and issuance separately",
        "The provider may still be preparing a card after payment clears. In the API, order.paid marks payment and card.delivered marks delivery. Keep the provider’s card ID alongside the internal order ID so finance can match both events.",
      ],
      [
        "Reconcile all sides",
        "The double-entry ledger records each payment with its asset and chain, the USD value, the Kestrel fee, the provider cost, Relay fees and refunds. Kestrel compares these entries with provider invoices and order receipts every day.",
      ],
      [
        "Export for the next step",
        "Download CSV for a spreadsheet or JSON for your own tools. Monthly statements and OpenTelemetry exports are planned and not available yet.",
      ],
    ],
    cta: cta("Open the ledger", "Export a sample ledger"),
    href: "/dashboard/ledger",
  },
};
function ContentHero({ label, title, children }) {
  return (
    <header className="content-hero">
      <Badge>{label}</Badge>
      <h1>{title}</h1>
      <p>{children}</p>
    </header>
  );
}
function Article({ slug }) {
  const data = guides[slug];
  if (!data) return <NotFound />;
  return (
    <>
      <ContentHero label={data.label} title={data.title}>
        {data.intro}
      </ContentHero>
      <article className="editorial">
        <a className="text-link" href="/blog">
          <ArrowLeft size={14} /> Back to journal
        </a>
        <div className="article-byline">
          {cta("Kestrel guide", "Kestrel guide · Sample workspace")}
        </div>
        {data.parts.map(([t, p]) => (
          <section key={t}>
            <h2>{t}</h2>
            <p>{p}</p>
          </section>
        ))}
        <div className="article-cta k-glass">
          <h3>See the workflow for yourself.</h3>
          {config.demo ? (
            <p>Explore the interactive workspace using sample data.</p>
          ) : (
            <p>
              The workspace places real orders. Developers can test first in the{" "}
              <a href="/developers#sandbox">sandbox</a>, where no money moves.
            </p>
          )}
          <Button href={data.href}>
            {data.cta} <ArrowUpRight size={15} />
          </Button>
        </div>
        <div className="article-next">
          <span>Keep exploring</span>
          {Object.entries(guides)
            .filter(([key]) => key !== slug)
            .slice(0, 2)
            .map(([key, g]) => (
              <a key={key} href={"/blog/" + key}>
                {g.title}
                <ArrowUpRight size={16} />
              </a>
            ))}
        </div>
      </article>
    </>
  );
}
function CaseDetail() {
  const [count, setCount] = useState(12);
  const [amount, setAmount] = useState(250);
  const valid =
    Number.isInteger(count) &&
    count >= 1 &&
    count <= 100 &&
    amount >= 25 &&
    amount <= 1000 &&
    Math.abs(Math.round(amount * 100) - amount * 100) < 1e-6;
  const rows = Array.from({ length: valid ? count : 0 }, (_, i) => ({
    email: `collaborator${i + 1}@example.com`,
    name: `Collaborator ${i + 1}`,
    amount,
    costCenter: "Studio",
    memo: "September project",
  }));
  return (
    <>
      <ContentHero
        label="Illustrative case study"
        title="A month-end payout, with everyone in view."
      >
        A studio pays twelve collaborators. Finance keeps one batch and twelve clear records.
      </ContentHero>
      <CaseStudy />
      <article className="editorial">
        <section>
          <h2>The situation</h2>
          <p>
            A project team finishes a month of work. The studio wants to send a $250 prepaid payout
            to each of twelve collaborators, while retaining a memo, cost center, and approval
            history.
          </p>
        </section>
        <section>
          <h2>The workflow</h2>
          <ol>
            <li>Prepare the recipient CSV and validate names, emails, and values.</li>
            <li>Review the $3,000 face value and the separate provider, Relay and Kestrel fees.</li>
            <li>Route the whole batch through the organization’s approval policy.</li>
            <li>Pay for the batch to issue the cards, then load each card with its own payment.</li>
            <li>Track each delivery, review failed rows and export the ledger.</li>
          </ol>
        </section>
        <div className="k-glass case-calculator">
          <Badge>Try the example</Badge>
          <h2>Make the batch your own.</h2>
          <div className="field-grid">
            <label className="k-field">
              Recipients
              <input
                type="number"
                min="1"
                max="100"
                value={count}
                onChange={(e) => setCount(Number(e.target.value))}
              />
            </label>
            <label className="k-field">
              Value per card (USD)
              <input
                type="number"
                min="25"
                max="1000"
                value={amount}
                onChange={(e) => setAmount(Number(e.target.value))}
              />
            </label>
          </div>
          <div className="calculator-total">
            <span>Batch face value</span>
            <strong>{valid ? money(count * amount) : "N/A"}</strong>
          </div>
          <p className="notice">
            These ranges apply to this example only. Live limits and eligibility depend on the
            provider. The total excludes fees. No payments or emails are sent.
          </p>
          <Button
            disabled={!valid}
            onClick={() => download("studio-payout-example.csv", toCSV(rows), "text/csv")}
          >
            <Download size={14} /> Download example CSV
          </Button>
        </div>
        <section>
          <h2>What the record can show</h2>
          <p>
            Finance can match each order to the batch, cost center and memo. A paid row that the
            provider cannot fulfil goes to review. Its refund returns to the paying wallet in USDG
            on Robinhood Chain. This is an illustrative workflow, with no measured delivery times or
            customer results.
          </p>
        </section>
        <Button href="/dashboard/bulk">
          {cta("Open bulk payouts", "Run the sample in the workspace")} <ArrowUpRight size={15} />
        </Button>
      </article>
    </>
  );
}
function Policy({ privacy }) {
  const doc = privacy ? privacyPolicy : terms;
  return (
    <>
      <ContentHero label={LEGAL_UPDATED} title={doc.title}>
        {doc.intro}
      </ContentHero>
      <article className="editorial">
        {doc.sections.map((s) => (
          <section key={s.heading}>
            <h2>{s.heading}</h2>
            {s.body.map((p) => (
              <p key={p}>{withContact(p)}</p>
            ))}
          </section>
        ))}
        <Button href={privacy ? "/terms" : "/privacy"} subtle>
          {privacy ? "Read the Terms of Service" : "Read the Privacy Policy"}{" "}
          <ArrowUpRight size={15} />
        </Button>
      </article>
    </>
  );
}
/** The contact address as a mail link. */
function withContact(text) {
  const [before, after] = text.split(LEGAL_CONTACT);
  if (after === undefined) return text;
  return (
    <>
      {before}
      <a href={`mailto:${LEGAL_CONTACT}`}>{LEGAL_CONTACT}</a>
      {after}
    </>
  );
}

function NotFound() {
  return (
    <>
      <ContentHero label="404" title="This page hasn’t taken flight.">
        The link may have changed. Return to the website or explore the workspace.
      </ContentHero>
      <div className="not-found-actions">
        <Button href="/">
          Back to home <ArrowLeft size={15} />
        </Button>
        <Button href="/dashboard" subtle>
          Open workspace
        </Button>
      </div>
    </>
  );
}
export default function Content({ path }) {
  useEffect(() => {
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }, []);
  return (
    <div className="content-page">
      <div className="content-grain" />
      <SiteNav />
      <main id="main">
        {path === "/docs" ? (
          <Docs />
        ) : path === "/developers" ? (
          <Developers />
        ) : path === "/case-study" ? (
          <CaseDetail />
        ) : path === "/privacy" ? (
          <Policy privacy />
        ) : path === "/terms" ? (
          <Policy />
        ) : path.startsWith("/blog/") ? (
          <Article slug={path.split("/")[2]} />
        ) : (
          <NotFound />
        )}
      </main>
      <Footer />
    </div>
  );
}

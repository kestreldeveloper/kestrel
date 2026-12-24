import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Building2,
  CalendarDays,
  Check,
  Code2,
  CreditCard,
  FileSpreadsheet,
  Fingerprint,
  Gem,
  Layers,
  Mail,
  MailCheck,
  Pause,
  Play,
  ReceiptText,
  Route,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { Button, PaymentCard, SectionTitle } from "./components.jsx";

// Public milestones in the Kestrel Overview, v2, section 6.
const milestones = [
  {
    name: "Storefront",
    icon: CreditCard,
    title: "The first payout",
    text: "Choose a card, region and amount. Pay in USDG on Robinhood Chain and track the order until the recipient gets their private card link.",
    details: ["Program limits and fees before signing", "Delivery status for each order"],
    link: "/dashboard/cards",
    action: "Explore single payouts",
  },
  {
    name: "Checkout",
    icon: Route,
    title: "More ways to fund a card",
    text: "Pay with ETH on Robinhood Chain or bridge USDC from Base, Arbitrum or Ethereum, or USDT from BNB Chain, through Relay.",
    details: ["Bridge fees shown before signing", "Payments settled on Robinhood Chain"],
    link: "/docs#providers",
    action: "Review provider requirements",
  },
  {
    name: "Controls",
    icon: ShieldCheck,
    title: "Who can spend and approve",
    text: "Set a limit for each card and a budget for the team. Route larger requests to the right approvers before anyone signs.",
    details: ["Passkey and wallet approvals", "An exportable ledger by cost center"],
    link: "/dashboard/approvals",
    action: "Explore team controls",
  },
  {
    name: "Bulk payouts",
    icon: FileSpreadsheet,
    title: "One file for the whole team",
    text: "Upload a CSV, check each row and approve the batch. Follow individual deliveries and flag any paid, unfulfilled orders for refund review.",
    details: ["Duplicate and amount checks", "Refunds in USDG on Robinhood Chain"],
    link: "/dashboard/bulk",
    action: "Explore bulk payouts",
  },
  {
    name: "Developers",
    icon: Code2,
    title: "Payouts inside your app",
    text: "Create an order through the API and send it to your organization for signature. Signed webhooks report what happens after payment.",
    details: ["A testnet sandbox and API documentation"],
    link: "/docs#api",
    action: "Explore API contracts",
  },
  {
    name: "Templates",
    icon: CalendarDays,
    title: "Repeat a payout run",
    text: "Save the details you use each month. Finance can match a contractor’s invoice with the payout, memo and cost center.",
    details: ["Reusable payout templates", "Monthly statements for reconciliation"],
    link: "/blog/payout-ledger",
    action: "Explore payout records",
  },
  {
    name: "Pools & agents",
    icon: Layers,
    title: "Pools and agent checkout",
    text: "Reserve cards for future payouts. Authorized agents could also buy a card with USDG on Robinhood Chain.",
    details: ["Provider-supported card inventory", "HTTP 402 checkout for agents"],
    phase: "Phase 2",
    link: "/dashboard/pools",
    action: "See card pools",
  },
  {
    name: "Enterprise",
    icon: Building2,
    title: "Delivery in your brand",
    text: "Give recipients a familiar name in their inbox. Enterprise programs can pair your logo and colors with the provider’s delivery email.",
    details: ["White-label email after launch", "Custom card art where the provider allows"],
    link: "/pricing",
    action: "Explore enterprise plans",
  },
  {
    name: "Metal",
    icon: Gem,
    title: "Executive metal",
    text: "A named physical card for organization owners, offered through the issuing provider’s premium program.",
    details: ["Provider eligibility and onboarding", "Limits set by the premium program"],
    phase: "Phase 3",
    link: "/waitlist",
    action: "Explore early access",
  },
];

const number = (index) => String(index + 1).padStart(2, "0");

function Pathway({ stops }) {
  return (
    <div className="km-path">
      {stops.map(([Icon, label], idx) => (
        <div key={label} style={{ "--step": idx }}>
          <span>
            <Icon size={17} />
          </span>
          {label}
        </div>
      ))}
    </div>
  );
}

function Sheet({ icon: Icon, title, tag, children }) {
  return (
    <div className="km-sheet">
      <div className="km-sheet-head">
        <Icon size={17} />
        {title}
        <small>{tag}</small>
      </div>
      {children}
    </div>
  );
}

function Rows({ values }) {
  return values.map(([key, label, value], index) => (
    <div className="km-row" key={key} style={{ "--step": index }}>
      <span>{key}</span>
      {label}
      <strong>{value}</strong>
      <Check size={16} />
    </div>
  ));
}

function Illustration({ index }) {
  switch (index) {
    case 0:
      return (
        <>
          <PaymentCard compact name="ALEX LEE" amount={250} />
          <Pathway
            stops={[
              [Wallet, "Funded"],
              [CreditCard, "Issued"],
              [MailCheck, "Emailed"],
            ]}
          />
        </>
      );
    case 1:
      return (
        <div className="km-route">
          <div className="km-asset">
            <span>USDC</span>Base
          </div>
          <div className="km-bridge">
            <span>Relay</span>
          </div>
          <div className="km-asset">
            <span>USDG</span>Robinhood Chain
          </div>
          <div className="km-receipt">
            <ReceiptText size={15} /> Payment receipt <Check size={15} />
          </div>
        </div>
      );
    case 2:
      return (
        <Sheet icon={Fingerprint} title="Approval policy" tag="Studio">
          <div className="km-value">
            $500<small>Approval threshold</small>
          </div>
          <Rows
            values={[
              ["AL", "Alex Lee", "Buyer"],
              ["MR", "Morgan Reed", "Approver"],
            ]}
          />
        </Sheet>
      );
    case 3:
      return (
        <Sheet icon={FileSpreadsheet} title="rewards.csv" tag="3 rows">
          <Rows
            values={[
              ["AL", "Alex Lee", "$250"],
              ["JC", "Jamie Chen", "$250"],
              ["SR", "Sam Rivera", "$250"],
            ]}
          />
          <div className="km-total">
            Batch face value <b>$750.00</b>
          </div>
        </Sheet>
      );
    case 4:
      return (
        <Sheet icon={Code2} title="POST /v1/checkout/quote" tag="API">
          <div className="km-events">
            {["Order created", "Signature received", "Payment confirmed", "card.delivered"].map(
              (event, i) => (
                <div key={event} style={{ "--step": i }}>
                  <span>{number(i)}</span>
                  {event}
                  <Check size={14} />
                </div>
              ),
            )}
          </div>
        </Sheet>
      );
    case 5:
      return (
        <Sheet icon={CalendarDays} title="Contractor payouts" tag="Monthly">
          <div className="km-month">
            {Array.from("MTWTFSS", (letter, i) => (
              <small key={i}>{letter}</small>
            ))}
            {Array.from({ length: 30 }, (_, i) => (
              <span key={i}>{i + 1}</span>
            ))}
          </div>
          <div className="km-total">
            <ReceiptText size={15} />
            Invoice review<b>30 Sep</b>
          </div>
        </Sheet>
      );
    case 6:
      return (
        <Sheet icon={Layers} title="Studio rewards" tag="Pool">
          <div className="km-value">
            08<small>Cards available</small>
          </div>
          <div className="km-stock">
            {Array.from({ length: 12 }, (_, i) => (
              <CreditCard size={22} key={i} style={{ "--step": i }} />
            ))}
          </div>
          <div className="km-total">
            Face value per card <b>$250.00</b>
          </div>
        </Sheet>
      );
    case 7:
      return (
        <Sheet icon={Mail} title="Payout email" tag="Preview">
          <div className="km-message">
            <span className="km-studio">S</span>
            <small>Studio rewards</small>
            <strong>Alex, your card is ready.</strong>
            <div>
              <CreditCard size={18} />
              Virtual prepaid card<b>$250</b>
            </div>
          </div>
        </Sheet>
      );
    default:
      return (
        <>
          <PaymentCard compact name="EXECUTIVE METAL" variant={2} />
          <div className="km-metal">
            <Gem size={16} />
            Premium program
          </div>
        </>
      );
  }
}

export function Roadmap() {
  const [active, setActive] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [visible, setVisible] = useState(false);
  const panel = useRef(null);
  const tabs = useRef([]);
  const total = milestones.length;
  const stage = milestones[active];

  useEffect(() => {
    let onScreen = false;
    const update = () => setVisible(onScreen && !document.hidden);
    const observer = new IntersectionObserver(
      ([entry]) => {
        onScreen = entry.isIntersecting && entry.intersectionRatio >= 0.2;
        update();
      },
      { threshold: 0.2 },
    );
    observer.observe(panel.current);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, []);

  useEffect(() => {
    const current = tabs.current[active];
    const track = current.parentElement;
    const shown = Math.round(track.clientWidth / current.offsetWidth);
    track.scrollTo({
      left: current.offsetLeft - Math.floor((shown - 1) / 2) * current.offsetWidth,
    });
  }, [active]);

  // Keep the progress bar and automatic advance on one clock, including hidden tabs.
  const select = (index, focus = false) => {
    setPlaying(false);
    const next = (index + total) % total;
    setActive(next);
    if (focus) tabs.current[next].focus({ preventScroll: true });
  };
  const handleKey = (event, index) => {
    const next = {
      ArrowRight: index + 1,
      ArrowDown: index + 1,
      ArrowLeft: index - 1,
      ArrowUp: index - 1,
      Home: 0,
      End: total - 1,
    }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      select(next, true);
    }
  };
  return (
    <section id="roadmap" className="k-section km">
      <SectionTitle label="The road ahead" title="Built in stages. Built to go further.">
        Follow the journey from a single payout to infrastructure for your business.
      </SectionTitle>
      <div className="km-shell" data-reveal data-visible={visible}>
        <div className="km-bar">
          <h3>Explore the build</h3>
          <span className="km-index">
            <b>{number(active)}</b> / {number(total - 1)}
          </span>
          <div className="km-controls">
            <button onClick={() => select(active - 1)} aria-label="Previous roadmap stage">
              <ArrowLeft size={17} />
            </button>
            <button
              onClick={() => setPlaying((p) => !p)}
              aria-pressed={playing}
              aria-label={playing ? "Pause roadmap" : "Play roadmap"}
            >
              {playing ? (
                <Pause size={14} fill="currentColor" />
              ) : (
                <Play size={14} fill="currentColor" />
              )}
            </button>
            <button onClick={() => select(active + 1)} aria-label="Next roadmap stage">
              <ArrowRight size={17} />
            </button>
          </div>
        </div>
        <div
          className="km-tabs"
          role="tablist"
          aria-label="Product roadmap stages"
          onFocus={() => setPlaying(false)}
        >
          {milestones.map(({ name, icon: Icon }, i) => (
            <button
              type="button"
              key={name}
              id={`roadmap-tab-${number(i)}`}
              ref={(el) => {
                tabs.current[i] = el;
              }}
              role="tab"
              aria-selected={active === i}
              aria-controls="roadmap-stage"
              tabIndex={active === i ? 0 : -1}
              onClick={() => select(i)}
              onKeyDown={(e) => handleKey(e, i)}
            >
              <Icon size={19} strokeWidth={1.55} />
              {name}
            </button>
          ))}
        </div>
        <div
          ref={panel}
          id="roadmap-stage"
          role="tabpanel"
          tabIndex={0}
          aria-labelledby={`roadmap-tab-${number(active)}`}
          onFocus={() => setPlaying(false)}
        >
          {playing && (
            <div
              key={`progress-${active}`}
              className="km-progress"
              onAnimationEnd={() => setActive((i) => (i + 1) % total)}
            />
          )}
          <div className="km-stage" key={active}>
            <div className="km-info">
              <div className="km-label">
                <b>K{number(active)}</b>Planned{stage.phase && ` · ${stage.phase}`}
              </div>
              <h4>{stage.title}</h4>
              <p>{stage.text}</p>
              <ul>
                {stage.details.map((detail) => (
                  <li key={detail}>
                    <Check size={15} />
                    {detail}
                  </li>
                ))}
              </ul>
              <Button href={stage.link}>
                {stage.action}
                <ArrowUpRight size={15} />
              </Button>
            </div>
            <div className={`km-scene km-scene-${active}`} aria-hidden="true">
              <Illustration index={active} />
            </div>
          </div>
        </div>
      </div>
      <p className="section-note">
        Illustrative previews. Launch timing depends on provider support and payment integration.
      </p>
    </section>
  );
}

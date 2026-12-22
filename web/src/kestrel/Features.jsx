import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  FileSpreadsheet,
  MailCheck,
  RotateCcw,
  Webhook,
  Braces,
} from "lucide-react";
import { Mark, cardTextures } from "./components.jsx";

function Delivery() {
  return (
    <div className="kf-delivery">
      <div
        className="kf-plastic"
        style={{ backgroundImage: "url(/assets/" + cardTextures[0] + ")" }}
      >
        <div className="kf-brand">
          <Mark />
          kestrel <span>PREPAID</span>
        </div>
        <img alt="" src="/assets/5WG7N5HA4rBuaonFVfti8G7TxE.png" />
        <div className="kf-card-foot">
          <strong>
            $250<span>.00</span>
          </strong>
          <span>•••• 2048</span>
        </div>
      </div>
      <span className="kf-wire" />
      <div className="kf-receipt">
        <MailCheck size={17} /> <span>Sent to Alex Lee</span>
        <Check size={15} />
      </div>
    </div>
  );
}

function Batch() {
  return (
    <div className="kf-batch">
      <div className="kf-file">
        <FileSpreadsheet size={17} />
        payouts.csv <span>3 rows</span>
      </div>
      <svg viewBox="0 0 252 47" className="kf-branches" fill="none">
        {[
          "M126 0 V10 Q126 24 112 24 H56 Q42 24 42 38 V47",
          "M126 0 V47",
          "M126 0 V10 Q126 24 140 24 H196 Q210 24 210 38 V47",
        ].map((d) => (
          <g key={d}>
            <path d={d} />
            <path d={d} pathLength="1" className="kf-flow" />
          </g>
        ))}
      </svg>
      <div className="kf-people">
        {["AL", "JC", "SR"].map((v, i) => (
          <div key={v} style={{ "--i": i }}>
            <div className="kf-initials">
              {v}
              <i>
                <Check size={10} strokeWidth={3} />
              </i>
            </div>
            <span>$250</span>
          </div>
        ))}
      </div>
      <div className="kf-batch-total">
        <span>3 rows verified</span> <b>$750.00</b>
      </div>
    </div>
  );
}

function Request() {
  return (
    <div className="kf-terminal">
      <div className="kf-request">
        <Braces size={16} />
        <b>POST</b> /v1/checkout/quote
        <span />
      </div>
      <div className="kf-json">
        <div>{"{"}</div>
        <div>
          {" "}
          "productId": <em>"visa_online"</em>,
        </div>
        <div>
          {" "}
          "amountUsd": <em>"250.00"</em>,
        </div>
        <div> "recipientEmail":</div>
        <div>
          {" "}
          <em>"alex@example.com"</em>
        </div>
        <div>{"}"}</div>
      </div>
      <div className="kf-response">
        <Webhook size={16} />
        <span>
          <i>Awaiting signature</i>
          <i>Payment confirmed</i>
          <i>card.delivered</i>
        </span>
        <Check size={14} />
      </div>
    </div>
  );
}

const features = [
  {
    title: "One card. One recipient.",
    text: "Choose a region and amount, then pay with crypto. Your recipient gets a private link by email and opens the card with a code.",
    label: "Explore cards",
    href: "/dashboard/cards",
    Scene: Delivery,
  },
  {
    title: "A team, paid together.",
    text: "Upload a CSV, check each row and send the batch for approval. Track delivery for each recipient.",
    label: "Try a bulk payout",
    href: "/dashboard/bulk",
    Scene: Batch,
  },
  {
    title: "Build it into your product.",
    text: "Request a card from your app. Your organization signs the payment and a webhook confirms delivery.",
    label: "View the API",
    href: "/docs#api",
    Scene: Request,
  },
];

function Demo({ feature: { title, text, label, href, Scene } }) {
  const ref = useRef(null);
  const [visible, setVisible] = useState(false);
  const [run, setRun] = useState(0);
  useEffect(() => {
    const node = ref.current;
    let inView = false;
    const sync = () => setVisible(inView && !document.hidden);
    const io = new IntersectionObserver(
      ([entry]) => {
        inView = entry.intersectionRatio >= 0.2;
        sync();
      },
      { threshold: [0, 0.2] },
    );
    io.observe(node);
    document.addEventListener("visibilitychange", sync);
    return () => {
      io.disconnect();
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return (
    <article ref={ref} className="kf-demo" data-reveal="" data-visible={visible}>
      <div className="kf-stage">
        <div key={run} className="kf-scene" aria-hidden="true">
          <Scene />
        </div>
        <button
          type="button"
          className="kf-replay"
          aria-label={"Replay animation for " + title}
          onClick={() => setRun((n) => n + 1)}
        >
          <RotateCcw size={14} />
        </button>
      </div>
      <div className="kf-copy">
        <h3>{title}</h3>
        <p>{text}</p>
        <a href={href}>
          {label}
          <ArrowUpRight size={15} />
        </a>
      </div>
    </article>
  );
}
export function Features() {
  return (
    <div className="kf-grid">
      {features.map((feature) => (
        <Demo key={feature.href} feature={feature} />
      ))}
    </div>
  );
}

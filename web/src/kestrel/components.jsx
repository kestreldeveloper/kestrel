import React, { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  ArrowRight,
  Trophy,
  Check,
  ChevronRight,
  X,
  Menu,
  Users,
  FileText,
  Code2,
  Mail,
  ShieldCheck,
  Briefcase,
  Gift,
  Layers,
  Calendar,
  Globe,
  Copy,
  Download,
  Play,
  Pause,
  CreditCard,
  Lock,
  CheckCheck,
  Sparkles,
} from "lucide-react";

export function Mark() {
  return <span className="brand-mark" aria-hidden="true" />;
}
export function Brand() {
  return (
    <a className="brand" href="/">
      <Mark />
      <span>kestrel</span>
    </a>
  );
}
export function Button({ children, href, subtle = false, ...props }) {
  return href ? (
    <a className={`k-button ${subtle ? "subtle" : ""}`} href={href} {...props}>
      {children}
    </a>
  ) : (
    <button className={`k-button ${subtle ? "subtle" : ""}`} {...props}>
      {children}
    </button>
  );
}
export function Badge({ children }) {
  return <span className="k-badge">{children}</span>;
}
export function SectionTitle({ label, title, children }) {
  return (
    <div className="k-section-title" data-reveal>
      <Badge>{label}</Badge>
      <h2>{title}</h2>
      {children && <p>{children}</p>}
    </div>
  );
}
export function SiteNav() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <nav className="k-site-nav">
        <Brand />
        <div className="k-site-links">
          <a href="/#features">Features</a>
          <a href="/pricing">Pricing</a>
          <a href="/blog">Journal</a>
        </div>
        <a className="nav-workspace" href="/dashboard">
          Open workspace
        </a>
        <button className="nav-toggle" aria-label="Open navigation" onClick={() => setOpen(true)}>
          <Menu size={24} />
        </button>
      </nav>
      {open && (
        <Dialog title="Navigation" onClose={() => setOpen(false)} className="nav-dialog">
          <a href="/#features">Features</a>
          <a href="/pricing">Pricing</a>
          <a href="/blog">Journal</a>
          <a href="/dashboard">Workspace</a>
        </Dialog>
      )}
    </>
  );
}
export function Dialog({ title, children, onClose, className = "" }) {
  const panel = useRef(null);
  useEffect(() => {
    const previous = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.current?.querySelector("input,button,a,select")?.focus();
    function onKey(e) {
      if (e.key === "Escape") onClose();
      if (e.key === "Tab") {
        const els = [...panel.current.querySelectorAll("a,button,input,select,textarea")].filter(
          (x) => !x.disabled,
        );
        if (e.shiftKey && document.activeElement === els[0]) {
          e.preventDefault();
          els.at(-1)?.focus();
        } else if (!e.shiftKey && document.activeElement === els.at(-1)) {
          e.preventDefault();
          els[0]?.focus();
        }
      }
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKey);
      previous?.focus();
    };
  }, [onClose]);
  return (
    <div
      className="dialog-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        ref={panel}
        className={`k-dialog ${className}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="dialog-head">
          <h2>{title}</h2>
          <button className="icon-button" onClick={onClose} aria-label="Close dialog">
            <X size={20} />
          </button>
        </div>
        {children}
      </section>
    </div>
  );
}
export function Resources() {
  return (
    <>
      <p className="footer-column-title">Explore</p>
      {[
        ["How it works", "/#how-it-works"],
        ["Case study", "/#case-study"],
        ["Roadmap", "/#roadmap"],
        ["About us", "/#about-us"],
        ["Documentation", "/docs"],
        ["Developers", "/developers"],
      ].map(([label, href]) => (
        <a className="footer-resource" key={href} href={href}>
          {label}
        </a>
      ))}
    </>
  );
}
export function Footer() {
  return (
    <footer className="k-footer">
      <div className="k-footer-main">
        <div>
          <Brand />
          <p>
            Prepaid cards, paid in crypto.
            <br />
            Built for businesses that pay people.
          </p>
          <LocalInterest />
        </div>
        <div>
          <p className="footer-column-title">Pages</p>
          {[
            ["Home", "/"],
            ["Pricing", "/pricing"],
            ["Journal", "/blog"],
            ["Early access", "/waitlist"],
            ["Terms of service", "/terms"],
            ["Privacy Policy", "/privacy"],
          ].map(([t, h]) => (
            <a className="footer-resource" key={h} href={h}>
              {t}
            </a>
          ))}
        </div>
        <div>
          <Resources />
        </div>
      </div>
      <Credit />
    </footer>
  );
}
export function Credit() {
  return <p className="k-credit">Kestrel · Built for businesses that pay people.</p>;
}
export function LocalInterest({ sourceProps, children }) {
  const [status, setStatus] = useState("");
  function submit(e) {
    e.preventDefault();
    const email = new FormData(e.currentTarget).get("Email");
    if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
      setStatus("Enter a valid company email.");
      return;
    }
    try {
      localStorage.setItem(
        "kestrel-interest",
        JSON.stringify({ email, at: new Date().toISOString() }),
      );
      setStatus("Interest saved on this device. No email was sent.");
    } catch {
      setStatus("This browser cannot save your interest. Try allowing local storage.");
    }
  }
  return (
    <>
      <form {...sourceProps} onSubmit={submit}>
        {children || (
          <>
            <label>
              Email
              <input name="Email" type="email" required placeholder="you@company.com" />
            </label>
            <Button type="submit">Save interest</Button>
          </>
        )}
      </form>
      <p className="interest-note" role="status">
        {status || "Preview form · saved only on this device"}
      </p>
    </>
  );
}
export const cardTextures = [
  "TqpeEXuxz5eCT9kOPqj8UlQBVas.jpeg",
  "q3gTUOBoxKAobXGtZtKxUomvqTc.jpeg",
  "xa6T7vk5deD5eQuASCT4wqR1agg.jpeg",
];
export function PaymentCard({
  name = "CONTRACTOR PAY",
  amount,
  variant = 0,
  last4 = "2048",
  compact = false,
}) {
  return (
    <div
      className={`payment-card ${compact ? "compact" : ""}`}
      style={{
        backgroundImage: `linear-gradient(120deg,rgba(0,0,0,.1),rgba(0,0,0,.2)),url('/assets/${cardTextures[variant % 3]}')`,
      }}
    >
      <span className="card-watermark" aria-hidden="true" />
      <div className="card-brand">
        <Mark />
        kestrel <span>PREPAID</span>
      </div>
      <img className="card-chip" src="/assets/5WG7N5HA4rBuaonFVfti8G7TxE.png" alt="" />
      <div className="card-bottom">
        <div>
          <span>{name}</span>
          {amount !== undefined && <strong>${Number(amount).toLocaleString()}</strong>}
          <small>{/^[0-9]{4}$/.test(last4) ? "•••• " + last4 + " · SAMPLE" : "SAMPLE"}</small>
        </div>
        <b>VISA</b>
      </div>
    </div>
  );
}
export function PhoneArt() {
  return (
    <div className="phone-art">
      <div className="phone-speaker" />
      <div className="phone-top">
        <span>9:41</span>
        <span>••• ▰</span>
      </div>
      <div className="phone-content">
        <Brand />
        <p className="muted">Your payout, ready to use.</p>
        <PaymentCard amount={250} compact />
        <div className="phone-status">
          <Check size={16} /> Card delivered
        </div>
        <div className="phone-detail">
          <span>From</span>
          <b>Studio workspace</b>
        </div>
        <div className="phone-detail">
          <span>Purpose</span>
          <b>September project</b>
        </div>
        <div className="phone-detail">
          <span>Card details</span>
          <b>Provided by issuer</b>
        </div>
        <p className="phone-notice"></p>
        <div className="art-action">
          View provider email <ArrowUpRight size={15} />
        </div>
        <small className="phone-notice">Illustrative recipient experience</small>
      </div>
      <div className="phone-home" />
    </div>
  );
}
export function UseCaseIcon({ index }) {
  const Icon = [Briefcase, Users, Gift, Calendar, Globe, Trophy][index % 6];
  return (
    <div className="usecase-icon">
      <Icon size={23} strokeWidth={1.5} />
    </div>
  );
}
export function CaseStudy() {
  return (
    <section id="case-study" className="k-section">
      <SectionTitle
        label="Case study · illustrative"
        title="One agency. Twelve people. One clear batch."
      >
        A worked example of a month-end contractor payout.
      </SectionTitle>
      <div className="k-glass case-panel" data-reveal>
        <div className="case-copy">
          <Badge>Agency payouts</Badge>
          <h3>
            From a spreadsheet
            <br />
            to a shared record.
          </h3>
          <p>
            A studio needs to reward twelve collaborators with $250 each. Finance wants one approved
            total and a record for every recipient.
          </p>
          <div className="case-stats">
            <div>
              <strong>12</strong>
              <span>Recipients</span>
            </div>
            <div>
              <strong>$3,000</strong>
              <span>Face value</span>
            </div>
            <div>
              <strong>01</strong>
              <span>Batch record</span>
            </div>
          </div>
          <Button href="/case-study">
            Explore the workflow <ArrowUpRight size={16} />
          </Button>
        </div>
        <div className="case-art">
          <div className="art-halo" />
          <div className="case-workflow">
            <div className="art-bar">
              <FileText size={16} /> SEPTEMBER / STUDIO <Badge>Sample</Badge>
            </div>
            {[
              ["01", "Prepare recipients", "CSV checked before funding"],
              ["02", "Approve the batch", "$3,000 face value · fees quoted separately"],
              ["03", "Fund once", "Chosen asset and network in the quote"],
              ["04", "Reconcile deliveries", "Per-recipient status and ledger export"],
            ].map(([num, t, p]) => (
              <div className="case-step" key={num}>
                <span>{num}</span>
                <div>
                  <h4>{t}</h4>
                  <p>{p}</p>
                </div>
                <Check size={16} />
              </div>
            ))}
          </div>
        </div>
      </div>
      <p className="section-note">
        Illustrative example, not customer results. Card eligibility, limits, fees, and delivery
        depend on the selected program.
      </p>
    </section>
  );
}
export function About() {
  return (
    <section id="about-us" className="k-section">
      <SectionTitle label="About us" title="Good work deserves a thoughtful payout.">
        Kestrel connects crypto-funded businesses with prepaid-card distribution.
      </SectionTitle>
      <div className="about-grid" data-reveal>
        <div>
          <p className="about-lead">
            Treasury is only useful when it can support the people doing the work.
          </p>
          <p>
            We’re building a clear way for organizations to pay contractors, affiliates, creators,
            and teams. A single card when it’s personal. A batch when it’s a program. An API when it
            belongs inside your product.
          </p>
          <Button href="/docs" subtle>
            Understand the platform <ArrowUpRight size={16} />
          </Button>
        </div>
        <div className="about-principles">
          {[
            [
              Mail,
              "Direct to the recipient",
              "We email a private link. Only the recipient can open the card, with a code.",
            ],
            [
              ShieldCheck,
              "Clear responsibilities",
              "Provider-issued cards. No customer balance held by Kestrel.",
            ],
            [
              Layers,
              "Built for the organization",
              "Every payout can carry a role, a policy, and a purpose.",
            ],
          ].map(([Icon, t, p]) => (
            <div key={t}>
              <Icon size={22} />
              <div>
                <h3>{t}</h3>
                <p>{p}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
export function download(name, text, type = "text/plain") {
  const blob = new Blob([text], { type });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
export function CopyButton({ value, label = "Copy" }) {
  const [status, setStatus] = useState("");
  return (
    <Button
      subtle
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setStatus("Copied");
        } catch {
          setStatus("Select and copy the text manually");
        }
      }}
    >
      <Copy size={14} />
      {status || label}
    </Button>
  );
}

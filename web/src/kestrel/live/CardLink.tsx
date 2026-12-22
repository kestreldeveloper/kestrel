import { type FormEvent, useEffect, useState } from "react";
import { ApiError, api, type CardDetails, type OpenedCard } from "../../lib/api";
import { ErrorBox } from "./ui";

/** `#ord_... .token`: the secret stays after the hash, which a browser never sends to a server. */
export function readCardLink(hash: string): { orderId: string; token: string } | null {
  const m = /^#(ord_[0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/.exec(hash);
  return m?.[1] && m[2] ? { orderId: m[1], token: m[2] } : null;
}

const grouped = (n: string) => n.replace(/(\d{4})(?=\d)/g, "$1 ");
const expiry = (d: CardDetails) => `${d.expMonth}/${d.expYear.slice(-2)}`;
const fields = (d: CardDetails): [string, string][] => [
  ["card number", d.number],
  ["expiry date", expiry(d)],
  ["security code", d.cvv],
];
const network = (productId: string) =>
  /mastercard/i.test(productId) ? "Mastercard" : /visa/i.test(productId) ? "VISA" : "";
const dollars = (micros: string) =>
  (Number(micros) / 1e6).toLocaleString("en-US", { style: "currency", currency: "USD" });

/** The card as a card. Until it is opened every figure is a dot, and a screen reader skips it. */
export function CardFace({
  card,
  details,
}: {
  card: OpenedCard["card"] | null;
  details: CardDetails | null;
}) {
  return (
    <dl className="live-card own-card" aria-hidden={details ? undefined : true}>
      <div className="own-card-brand">
        <img src="/brand/kestrel-icon.png" alt="" width="64" height="64" />
        <span>kestrel</span>
        <small>Prepaid</small>
      </div>
      <img className="own-card-chip" src="/assets/5WG7N5HA4rBuaonFVfti8G7TxE.png" alt="" />
      <div className="own-card-number">
        <dt className="sr-only">Card number</dt>
        <dd className="mono">{details ? grouped(details.number) : "•••• •••• •••• ••••"}</dd>
      </div>
      <div className="own-card-row">
        <div>
          <dt>Expires</dt>
          <dd className="mono">{details ? expiry(details) : "••/••"}</dd>
        </div>
        <div>
          <dt>Security code</dt>
          <dd className="mono">{details?.cvv ?? "•••"}</dd>
        </div>
        {card && (
          <div>
            <dt>Loaded</dt>
            <dd className="mono">{dollars(card.amountMicros)}</dd>
          </div>
        )}
        {card && <b>{network(card.productId)}</b>}
      </div>
    </dl>
  );
}

const asError = (e: unknown) => (e instanceof Error ? e : new Error("Something went wrong."));

/** The recipient's private card page: own address, emailed code, then the card. Nothing is kept in the browser. */
export function CardLink() {
  const [link, setLink] = useState<ReturnType<typeof readCardLink> | undefined>(undefined);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [opened, setOpened] = useState<OpenedCard | null>(null);
  const [details, setDetails] = useState<CardDetails | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [copied, setCopied] = useState("");

  useEffect(() => {
    const read = () => setLink(readCardLink(window.location.hash));
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  // the card leaves the screen when the session ends
  useEffect(() => {
    if (!opened) return;
    const t = setTimeout(() => {
      setOpened(null);
      setDetails(null);
      setSent(false);
      setCode("");
      setError(new Error("This page timed out to keep your card safe. Ask for a new code."));
    }, opened.expiresInSec * 1000);
    return () => clearTimeout(t);
  }, [opened]);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setOpened(null);
        setDetails(null);
        setSent(false);
      }
      setError(asError(e));
    } finally {
      setBusy(false);
    }
  }

  if (link === undefined) return null;
  if (link === null)
    return (
      <div className="page narrow">
        <h1>Your card</h1>
        <p>This link is not complete. Open it again from the email we sent you.</p>
      </div>
    );

  const askCode = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.cardLinkCode({ ...link, email: email.trim() });
      setCode("");
      setSent(true);
    });
  };
  const open = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const o = await api.cardLinkOpen({ ...link, code: code.trim() });
      setOpened(o);
      setDetails(await api.cardLinkDetails(o.session));
      setCopied("");
    });
  };

  return (
    <div className="page narrow">
      <h1>Your card</h1>
      {error && <ErrorBox error={error} />}
      {!details && <CardFace card={opened?.card ?? null} details={null} />}
      {opened && details ? (
        <>
          <CardFace card={opened.card} details={details} />
          <div className="own-card-copy">
            {fields(details).map(([label, value]) => (
              <button
                key={label}
                type="button"
                className="k-button"
                onClick={() =>
                  void run(async () => {
                    await navigator.clipboard.writeText(value);
                    setCopied(label);
                  })
                }
              >
                {copied === label ? "Copied" : `Copy ${label}`}
              </button>
            ))}
          </div>
          <p className="sr-only" role="status">
            {copied ? `Copied the ${copied}.` : ""}
          </p>
          <p>
            Use it for online purchases. If a shop asks for a verification code, the card provider
            emails it to you.
          </p>
          <p className="small muted">
            Kestrel does not save these details. This page closes the card after 15 minutes; you can
            open your link again whenever you need it.
          </p>
        </>
      ) : opened ? (
        <button
          type="button"
          className="k-button"
          disabled={busy}
          onClick={() =>
            void run(async () => setDetails(await api.cardLinkDetails(opened.session)))
          }
        >
          Show my card
        </button>
      ) : sent ? (
        <form onSubmit={open}>
          <p role="status">We emailed a 6-digit code to {email.trim()}.</p>
          <label>
            <span>Code</span>
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            />
          </label>
          <button type="submit" className="k-button" disabled={busy || code.length !== 6}>
            Open my card
          </button>{" "}
          <button
            type="button"
            className="k-button subtle"
            disabled={busy}
            onClick={() => setSent(false)}
          >
            Send a new code
          </button>
        </form>
      ) : (
        <form onSubmit={askCode}>
          <p>
            To open your card, enter the email address this link was sent to. We will email you a
            code.
          </p>
          <label>
            <span>Email</span>
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <button type="submit" className="k-button" disabled={busy || !email.includes("@")}>
            Email me a code
          </button>
        </form>
      )}
    </div>
  );
}

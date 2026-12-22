import { usd } from "../../lib/money";

/** What the figures on an opened card are. */
export type Figures = { number: string; expiry: string; cvv: string };

export const networkName = (network: string) =>
  /mastercard/i.test(network) ? "Mastercard" : /visa/i.test(network) ? "Visa" : network;

/**
 * The Kestrel card, drawn. Without figures it shows dots and is decoration only (a screen reader skips it); the page
 * around it says the same in words.
 */
export function CardArt({
  network = "",
  amountMicros,
  amountLabel = "Loaded",
  figures = null,
}: {
  network?: string;
  amountMicros?: string | null;
  amountLabel?: string;
  figures?: Figures | null;
}) {
  const mark = networkName(network);
  return (
    <div className="own-card" aria-hidden={figures ? undefined : true}>
      <div className="own-card-brand">
        <img src="/brand/kestrel-icon.png" alt="" width="64" height="64" />
        <span>kestrel</span>
        <small>Prepaid</small>
      </div>
      <img className="own-card-chip" src="/assets/5WG7N5HA4rBuaonFVfti8G7TxE.png" alt="" />
      {mark && <b className="own-card-mark">{mark === "Visa" ? "VISA" : mark}</b>}
      <dl>
        <div className="own-card-number">
          <dt className="sr-only">Card number</dt>
          <dd className="mono">{figures?.number ?? "•••• •••• •••• ••••"}</dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd className="mono">{figures?.expiry ?? "••/••"}</dd>
        </div>
        <div>
          <dt>Security code</dt>
          <dd className="mono">{figures?.cvv ?? "•••"}</dd>
        </div>
        {amountMicros && (
          <div className="own-card-amount">
            <dt>{amountLabel}</dt>
            <dd className="mono">{usd(amountMicros)}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

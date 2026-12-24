import type { Checkout, Product } from "../../lib/api";
import { cardInfo, cardSummary, expiryText, networkName } from "../../lib/cardInfo";
import { describeFee, usd } from "../../lib/money";
import { CardArt } from "./CardArt";

const AMOUNTS = ["25", "50", "100", "250"];

/** One tile per card on offer. The radio keeps the id `card-<product id>`, so the page can put the focus on it. */
export function CardPicker({
  products,
  chosen,
  onChoose,
}: {
  products: Product[];
  chosen: string;
  onChoose: (id: string) => void;
}) {
  return (
    <div className="pick-row" role="radiogroup" aria-label="Card">
      {products.map((p) => {
        const info = cardInfo(p.id);
        return (
          <label key={p.id} className="pick">
            <input
              type="radio"
              name="card"
              id={`card-${p.id}`}
              checked={p.id === chosen}
              onChange={() => onChoose(p.id)}
            />
            <NetworkMark network={p.network} />
            <span className="pick-text">
              <span className="pick-title">
                <strong>{info?.label ?? networkName(p.network)}</strong>
                {info && <span className="pick-bin">BIN {info.bin}</span>}
                {info?.tag && <span className="pick-tag">{info.tag}</span>}
              </span>
              <small>{cardSummary(p)}</small>
            </span>
            <span className="pick-from">From {usd(p.minUsdMicros)}</span>
            <span className="pick-dot" aria-hidden="true" />
          </label>
        );
      })}
    </div>
  );
}

function NetworkMark({ network }: { network: string }) {
  const name = networkName(network);
  if (name === "Mastercard")
    return (
      <svg className="pick-mark" viewBox="0 0 36 24" role="img" aria-label="Mastercard">
        <circle cx="13" cy="12" r="10" fill="#EB001B" />
        <circle cx="23" cy="12" r="10" fill="#F79E1B" />
        <path d="M18 3.34a10 10 0 0 1 0 17.32 10 10 0 0 1 0-17.32z" fill="#FF5F00" />
      </svg>
    );
  return (
    <span className={`pick-mark${name === "Visa" ? " visa" : ""}`}>
      {name === "Visa" ? "VISA" : name}
    </span>
  );
}

/** The Provider's own words, or a plain warning when the catalogue did not send them. */
export function CardRules({ product }: { product?: Product }) {
  return product?.rules ? (
    <p className="small">
      <strong>Provider rules and bank fees:</strong> {product.rules}
    </p>
  ) : (
    <p className="small warn-text">
      The Provider&apos;s rules and bank fees for this card could not be shown. Ask support before
      you pay.
    </p>
  );
}

export function CardTerms({ product }: { product: Product }) {
  return (
    <>
      <dl className="term-grid">
        <div>
          <dt>Amount</dt>
          <dd>
            {usd(product.minUsdMicros)} to {usd(product.maxUsdMicros)}
          </dd>
        </div>
        <div>
          <dt>Provider fee</dt>
          <dd>{describeFee(product.feeBps, product.feeFlatMicros)}</dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd>{expiryText(product)}</dd>
        </div>
        <div>
          <dt>Apple Pay</dt>
          <dd>{product.applePay ? "Yes" : "No"}</dd>
        </div>
      </dl>
      <CardRules product={product} />
      <p className="small muted">
        Card terms (limits, regions, prohibited uses such as ATM or cash) are the Provider&apos;s.
        The first digits can differ when the Provider has run out of a range.
      </p>
    </>
  );
}

/** Quick amounts under an amount field; only those the card takes. */
export function AmountChips({
  amount,
  min = 0n,
  max,
  disabled,
  onPick,
}: {
  amount: string;
  min?: bigint;
  max?: bigint;
  disabled?: boolean;
  onPick: (amount: string) => void;
}) {
  const fits = (a: string) => {
    const m = BigInt(a) * 1_000_000n;
    return m >= min && (max === undefined || m <= max);
  };
  return (
    <div className="chip-row" role="group" aria-label="Quick amounts">
      {AMOUNTS.filter(fits).map((a) => (
        <button
          key={a}
          type="button"
          className="chip"
          aria-pressed={amount.trim() === a}
          disabled={disabled}
          onClick={() => onPick(a)}
        >
          ${a}
        </button>
      ))}
    </div>
  );
}

const share = (micros: bigint, bps: number) => (micros * BigInt(bps) + 9_999n) / 10_000n;

const CENT = 10_000n;

/** What an order costs before the bridge fee, within a cent of the quote, which has the exact figures. */
export function estimate(product: Product, kestrelFeeBps: number, amountMicros: bigint) {
  // the Provider takes its share out of what is sent, so the share is of the amount before the fee, in whole cents
  const kept = (10_000n - BigInt(product.feeBps)) * CENT;
  const cents = (amountMicros * BigInt(product.feeBps) + kept - 1n) / kept;
  const provider = cents * CENT + BigInt(product.feeFlatMicros);
  const kestrel = share(amountMicros, kestrelFeeBps);
  return { provider, kestrel, total: amountMicros + provider + kestrel };
}

/**
 * What loading a card takes before the bridge fee, by the same estimate without the issue fee, and less the Kestrel fee
 * where it was part of the payment that issued the card. An API that does not say what a load pays: less the Provider
 * fee of that payment, which is the issue fee or a little more.
 */
export function loadEstimate(
  product: Product,
  kestrelFeeBps: number,
  amountMicros: bigint,
  paid: { providerFeeMicros: string; kestrelFeeMicros: string },
) {
  const flat = product.loadFeeFlatMicros;
  const e = estimate(
    { ...product, feeFlatMicros: flat ?? product.feeFlatMicros },
    kestrelFeeBps,
    amountMicros,
  );
  const left = (fee: bigint, done: string) => (fee > BigInt(done) ? fee - BigInt(done) : 0n);
  const provider = flat === undefined ? left(e.provider, paid.providerFeeMicros) : e.provider;
  return amountMicros + provider + left(e.kestrel, paid.kestrelFeeMicros);
}

export function EstimateTable({
  product,
  kestrelFeeBps,
  amountMicros,
}: {
  product: Product;
  kestrelFeeBps: number;
  amountMicros: bigint;
}) {
  const e = estimate(product, kestrelFeeBps, amountMicros);
  const rows: [string, bigint][] = [
    ["On the card", amountMicros],
    ["Provider fee", e.provider],
    ["Kestrel fee", e.kestrel],
  ];
  return (
    <table className="fees">
      <caption>Estimate in USD</caption>
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}>
            <th scope="row">{k}</th>
            <td className="num">{usd(v.toString())}</td>
          </tr>
        ))}
        <tr>
          <th scope="row">Bridge fee</th>
          <td className="num">in your quote</td>
        </tr>
        <tr className="total">
          <th scope="row">About</th>
          <td className="num">{usd(e.total.toString())}</td>
        </tr>
      </tbody>
    </table>
  );
}

const DONE: Record<string, number> = {
  quoted: 0,
  built: 0,
  landed: 1,
  bridged: 2,
  paid: 2,
  issued: 3,
  fulfilled: 9,
};

/** The steps of an order and how many are done; null when the order left the usual path. */
export function orderSteps(order: Pick<Checkout, "leg" | "topupRequired" | "status" | "progress">) {
  const done = DONE[order.progress?.status ?? order.status];
  if (done === undefined) return null;
  const steps =
    order.leg === "topup"
      ? ["Payment received", "Sent to the Provider", "Money on the card"]
      : order.topupRequired
        ? ["Payment received", "Sent to the Provider", "Card issued", "Card loaded"]
        : ["Payment received", "Sent to the Provider", "Card issued and loaded"];
  return { steps, done: Math.min(done, steps.length) };
}

/** Top of the order page: the card and how far it is. */
export function OrderHero({ order }: { order: Checkout }) {
  const s = orderSteps(order);
  const complete = !!s && s.done === s.steps.length;
  // loaded more than once: the first amount says nothing about the card any more
  const again = (order.progress?.topup?.credited ?? 0) > 1;
  return (
    <div className="order-hero">
      <CardArt
        amountMicros={again || !s ? null : order.fees.cardMicros}
        amountLabel={complete ? "Loaded" : "To load"}
      />
      {s && (
        <ol className="steps">
          {s.steps.map((label, i) => {
            const state = i < s.done ? "done" : i === s.done ? "now" : "next";
            return (
              <li key={label} className={state} aria-current={state === "now" ? "step" : undefined}>
                <span>{label}</span>
                <small>{state === "done" ? "Done" : state === "now" ? "Next" : ""}</small>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

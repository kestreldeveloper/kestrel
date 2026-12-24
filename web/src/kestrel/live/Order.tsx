import { useEffect, useState } from "react";
import { CopyButton } from "../components.jsx";
import { Link, useNavigate, useParams, useSearchParams } from "./nav";
import { OrderHero } from "./BuyParts";
import { CardTopupPanel } from "./CardTopupPanel";
import { LockCountdown, msLeft } from "./Countdown";
import { FeeTable } from "./FeeTable";
import { Address, ErrorBox, Loading, Notice } from "./ui";
import { UnfinishedOrder } from "./Unfinished";
import { ApiError, api } from "../../lib/api";
import { ethWithUsd, usdg } from "../../lib/money";
import { allConfirmed, type PayEntry, settleEntry } from "../../lib/payJournal";
import { orderSeen, useStartedPayments } from "../../lib/unfinished";
import { useApi, useNow } from "../../lib/useApi";

const STATUS_TEXT: Record<string, string> = {
  quoted: "Quoted. Nothing has been paid.",
  built: "Payment built and waiting for the buyer to sign. Nothing has been paid yet.",
  landed: "Payment seen on Robinhood Chain. Waiting for the bridge.",
  bridged: "Bridged by Relay. Waiting for the Provider to mark the invoice paid.",
  paid: "Paid. The Provider is issuing the card.",
  issued: "Card issued with a zero balance. Load it with a second payment on this page.",
  fulfilled: "Card issued and loaded. It can be loaded again on this page.",
  refunded: "Refunded in USDG on Robinhood Chain to the paying wallet.",
  expired:
    "No payment was seen before the price lock ended. If you paid, do not pay again: contact support with this order id.",
  review: "Under review. Do not pay again. Contact support with this order id.",
};

/** A finished load payment: the card is loaded again from the card's own order, which this page links to. */
const LOAD_DONE =
  "The money is on the card. To load the card again, open the card's own order, linked below.";

const orderLink = (id: string) => `${window.location.origin}/order/${encodeURIComponent(id)}`;

/** For an order that is not paid and whose quote is gone, or that is paid with its batch. */
const NOT_PAYABLE = "No payment seen yet. It cannot be paid on this page.";

const isHash = (s: string): s is `0x${string}` => /^0x[0-9a-fA-F]{64}$/.test(s);

export function OrderLookup() {
  const navigate = useNavigate();
  const [id, setId] = useState("");
  const valid = /^ord_[0-9a-f]{32}$/.test(id.trim());
  return (
    <div className="page narrow">
      <h1>Order lookup</h1>
      <p className="muted">Enter the order id shown at checkout. It starts with ord_.</p>
      <form
        className="lookup"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) navigate(`/order/${id.trim()}`);
        }}
      >
        <label>
          <span>Order id</span>
          <input
            className="mono"
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="ord_…"
          />
        </label>
        <button type="submit" className="k-button" disabled={!valid}>
          Look up
        </button>
      </form>
      {id.trim() && !valid && (
        <p className="field-error">An order id is ord_ followed by 32 letters and digits.</p>
      )}
    </div>
  );
}

export function Order() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const txs = (params.get("tx") ?? "").split(",").filter(isHash);
  const note = params.get("note");
  const order = useApi(() => api.checkout(id), [id], 10_000);
  const now = useNow(5000);
  const started = useStartedPayments("order").find((e) => e.id === id && !e.settled);
  const startedLoad = useStartedPayments("load").find((e) => e.id === id && !e.settled);
  // on chain and not matched yet: the notice of the payment (?tx) says so, or else the box does
  const told = (e: PayEntry) => allConfirmed(e) && txs.length > 0;
  // the server has the payment: nothing is left to continue
  const seen = order.state === "ready" && orderSeen(order.data) === "seen";
  useEffect(() => {
    if (seen) settleEntry(id);
  }, [seen, id]);
  const status = order.data?.progress?.status ?? order.data?.status ?? "";
  // paid, or just sent, and the balance is still to be paid: only this page can load the card
  const toLoad =
    order.data?.topupRequired === true &&
    order.data.leg !== "topup" &&
    (seen || txs.length > 0) &&
    !["fulfilled", "refunded", "expired"].includes(status);

  return (
    <div className="page narrow">
      <p className="small">
        <Link to="/order">Order lookup</Link>
      </p>
      <h1>Order</h1>
      <p className="mono addr">{id}</p>

      {txs.length > 0 && (
        <Notice tone="ok">
          Your payment was sent.{" "}
          {note === "unrecorded" || note === "failed"
            ? "The API did not record the transaction yet; it is tracked on Robinhood Chain by the order below."
            : "It is recorded against this order."}
        </Notice>
      )}

      {started && !seen && !told(started) && <UnfinishedOrder entry={started} onOrderPage />}
      {startedLoad && !seen && !told(startedLoad) && startedLoad.card && (
        <Notice tone="warn">
          This load payment is not finished. Do not pay again: check and continue it on{" "}
          <Link to={`/order/${encodeURIComponent(startedLoad.card)}`}>the card&apos;s page</Link>.
        </Notice>
      )}

      {order.state === "loading" && <Loading label="Loading the order" />}
      {order.state === "error" &&
        (order.error instanceof ApiError && order.error.status === 404 ? (
          <Notice tone="warn">No order with this id. Check the id from your checkout.</Notice>
        ) : (
          <ErrorBox error={order.error} retry={order.reload} />
        ))}
      {order.state === "ready" && (
        <>
          {order.error && (
            <Notice tone="warn">
              This page could not refresh: {order.error.message} It shows the last known state and
              keeps trying.
            </Notice>
          )}
          {toLoad && (
            <Notice>
              <p>
                <strong>Save this link: you need it to load the card.</strong>
              </p>
              <p className="mono addr">{orderLink(id)}</p>
              <CopyButton value={orderLink(id)} label="Copy link" />
            </Notice>
          )}
          <OrderHero order={order.data} />
          {order.data.topupRequired &&
            order.data.leg !== "topup" &&
            !["refunded", "expired"].includes(status) && <CardTopupPanel card={order.data} />}
          <dl className="facts order-facts">
            <div>
              <dt>Status</dt>
              <dd>
                {/* progress is the order record the worker moves; the top-level status is the quote's copy */}
                <strong>{status}</strong>
                <span className="muted">
                  {" "}
                  ·{" "}
                  {order.data.quoteExpired && status === "built"
                    ? NOT_PAYABLE
                    : order.data.leg === "topup" && status === "fulfilled"
                      ? LOAD_DONE
                      : (STATUS_TEXT[status] ?? "In progress.")}
                </span>
              </dd>
            </div>
            {order.data.pay && (
              <div>
                <dt>Paid with</dt>
                <dd className="mono">
                  {order.data.pay.asset === "ETH"
                    ? ethWithUsd(order.data.pay.amount, order.data.ethUsdPrice8)
                    : usdg(order.data.pay.amount)}
                </dd>
              </div>
            )}
            {order.data.leg === "topup" && order.data.parentOrderId && (
              <div>
                <dt>Balance payment for</dt>
                <dd>
                  <Link className="mono" to={`/order/${order.data.parentOrderId}`}>
                    {order.data.parentOrderId}
                  </Link>
                </dd>
              </div>
            )}
            <div>
              <dt>Relay request</dt>
              <dd className="mono addr">{order.data.relayRequestId}</dd>
            </div>
            {order.data.batchHash && (
              <div>
                <dt>Batch hash</dt>
                <dd className="mono addr">{order.data.batchHash}</dd>
              </div>
            )}
            {txs.length > 0 && (
              <div>
                <dt>Transactions</dt>
                <dd>
                  <ul className="plain">
                    {txs.map((h) => (
                      <li key={h}>
                        <Address value={h} kind="tx" />
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            )}
          </dl>
          {status === "built" &&
            txs.length === 0 &&
            !order.data.quoteExpired &&
            msLeft(order.data.lockedUntil, now) > 0 && (
              <LockCountdown
                until={order.data.lockedUntil}
                asset={order.data.pay?.asset ?? "USDG"}
              />
            )}
          <FeeTable
            fees={order.data.fees}
            caption="Fees in USD"
            cardLater={order.data.topupRequired === true && order.data.leg !== "topup"}
          />
          <p className="small muted">
            This page refreshes every 10 seconds. The card itself is shown only to its recipient,
            through the private link we email them.
          </p>
        </>
      )}
    </div>
  );
}
